// Relais vers l'API WaniKani pour l'écran « Reviews WaniKani » (public/js/wk-reviews.js).
//
// Le navigateur n'appelle jamais api.wanikani.com pour les reviews : il appelle /api/wk/v2/…, et ce serveur
// refait l'appel avec la clé WaniKani de l'utilisateur connecté, celle de Réglages → WaniKani (settings.wk,
// gardée avec le compte, voir src/store.js). Le navigateur ne l'envoie pas : le serveur la lit chez lui.
// Raison du relais : un POST /reviews venant d'une page porte un en-tête Origin (« null » en fichier local) que
// WaniKani refuse (422). Depuis Node, aucun Origin, Referer ni cookie n'est envoyé : seulement la clé et la version.
//
// Ce n'est pas un proxy ouvert : hôte fixe, chemins et paramètres en liste blanche, corps du POST reconstruit.
//   GET  user, assignments, assignments/:id, subjects, study_materials
// Plus GET /api/wk/can-send et /api/wk/can-start : la clé a-t-elle le droit d'enregistrer des reviews, de commencer
// des leçons ? (voir canDo)
//   POST reviews   { review: { assignment_id, incorrect_meaning_answers, incorrect_reading_answers } }
//   PUT  assignments/:id/start   corps vide ({}) : la leçon est faite, l'item passe en Apprentice 1 (irréversible)
// Les liens de pagination (pages.next_url) sont réécrits vers api/wk/v2/… (relatif), pour qu'eux aussi passent par ici.
//
// Réponses au navigateur :
//   2xx           la réponse de WaniKani, telle quelle (liens réécrits)
//   502 { wk, error, code }   WaniKani a répondu une erreur : `wk` = son code HTTP, `error` = son message exact
//   504 { network, error }    WaniKani injoignable ou trop lent. Pour un POST : on ne sait pas s'il a abouti
//   503 { disabled, error }   pas de clé WaniKani dans les réglages du compte
//   400 / 404 / 405           requête refusée ici, sans appeler WaniKani
//   Pour un POST ou un PUT, un 504 veut dire : on ne sait pas s'il a abouti.
//
// Limite WaniKani : 60 requêtes par minute et par clé. On en garde la trace (par clé) pour ne pas la dépasser, et
// un 429 est réessayé ici après la fin de la fenêtre. Les subjects (contenu qui change rarement) sont gardés en
// mémoire, par clé aussi : chacun ne reçoit que ce que sa clé lui donne (abonnement).
//
// La clé n'est jamais écrite dans les logs.

const WK_BASE = "https://api.wanikani.com/v2/";
const LOCAL_BASE = "/api/wk/v2/";
const LOCAL_LINK = "api/wk/v2/";   // liens renvoyés au navigateur : relatifs, comme les autres appels de l'appli
const REVISION = "20170710";
const TIMEOUT_MS = 20000;
const RATE_PER_MIN = 55;          // sous 60 : la page utilise aussi la clé directement (js/wanikani.js)
const MAX_429_RETRIES = 2;
const MAX_WAIT_MS = 65000;
const SUBJECT_TTL_MS = 24 * 3600e3;
const SUBJECT_CACHE_MAX = 12000;  // ~9 000 subjects sur WaniKani
const MAX_IDS = 1000;

// Chemins autorisés en lecture, et paramètres acceptés pour chacun (les autres sont refusés).
const PAGE = ["page_after_id", "page_before_id"];
const GET_ROUTES = [
  { re: /^user$/, params: [] },
  { re: /^assignments\/\d{1,12}$/, params: [] },
  { re: /^assignments$/, params: [...PAGE, "available_after", "available_before", "burned", "hidden", "ids", "immediately_available_for_lessons",
    "immediately_available_for_review", "in_review", "levels", "srs_stages", "started", "subject_ids", "subject_types", "unlocked", "updated_after"] },
  { re: /^subjects$/, params: [...PAGE, "ids", "types", "slugs", "levels", "hidden", "updated_after"] },
  { re: /^study_materials$/, params: [...PAGE, "ids", "subject_ids", "subject_types", "hidden", "updated_after"] },
];
const PARAM_VALUE = /^[\w,.:+\-]{0,8000}$/;   // nombres, listes, dates ISO, true/false

const crypto = require("crypto");
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
const isCount = n => Number.isInteger(n) && n >= 0 && n <= 999;

// options : { keyOf(user) → clé WaniKani ou "", fetch, sleep, now, log } ; les quatre derniers pour les tests.
function createWanikani(options = {}) {
  const keyOf = options.keyOf || (() => "");
  const doFetch = options.fetch || globalThis.fetch;
  const sleep = options.sleep || sleepMs;
  const now = options.now || Date.now;
  const log = options.log || console;

  // État par clé : limite (fenêtre glissante d'une minute, fin de fenêtre annoncée par WaniKani) et subjects.
  // Rangé sous l'empreinte de la clé, pas sous la clé elle-même.
  const perKey = new Map();
  function stateOf(key) {
    const h = crypto.createHash("sha256").update(key).digest("hex");
    if (!perKey.has(h)) perKey.set(h, { key, recent: [], blockedUntil: 0, subjects: new Map(), can: {} });
    const st = perKey.get(h);
    perKey.delete(h);   // en dernier : les clés oubliées depuis longtemps sortent en premier
    perKey.set(h, st);
    while (perKey.size > 50) perKey.delete(perKey.keys().next().value);
    return st;
  }

  // Attend d'avoir le droit de faire un appel sans dépasser la limite de cette clé.
  async function takeSlot(st) {
    for (;;) {
      const t = now();
      while (st.recent.length && st.recent[0] <= t - 60000) st.recent.shift();
      const wait = Math.max(st.blockedUntil - t, st.recent.length >= RATE_PER_MIN ? st.recent[0] + 60000 - t : 0);
      if (wait <= 0) { st.recent.push(t); return; }
      await sleep(Math.min(wait + 50, MAX_WAIT_MS));
    }
  }

  // Fin de la fenêtre de limite, d'après les en-têtes de WaniKani (RateLimit-Reset : secondes Unix).
  function noteLimits(st, res) {
    const reset = +res.headers.get("ratelimit-reset") * 1000;
    const remaining = res.headers.get("ratelimit-remaining");
    if (res.status === 429 || remaining === "0") st.blockedUntil = Math.min(now() + MAX_WAIT_MS, reset > now() ? reset + 500 : now() + 15000);
  }

  // Appel à WaniKani avec la clé de `st`. Renvoie { status, json, text } ou { network: true, timeout }.
  async function call(st, method, path, body) {
    for (let attempt = 0; ; attempt++) {
      await takeSlot(st);
      const headers = { Authorization: "Bearer " + st.key, "Wanikani-Revision": REVISION, Accept: "application/json", "User-Agent": "kanji-keiko" };
      if (body) headers["Content-Type"] = "application/json";
      let res, text;
      try {
        res = await doFetch(WK_BASE + path, {
          method, headers, body: body ? JSON.stringify(body) : undefined,
          redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        text = await res.text();
      } catch (e) {
        log.warn(`WaniKani ${method} ${path.split("?")[0]} : pas de réponse (${e.name})`);
        return { network: true, timeout: e.name === "TimeoutError" };
      }
      noteLimits(st, res);
      // 429 : WaniKani n'a rien fait ; on réessaie après la fin de la fenêtre (takeSlot attend).
      if (res.status === 429 && attempt < MAX_429_RETRIES) continue;
      let json = null;
      try { json = JSON.parse(text); } catch (e) {}
      if (!res.ok) log.warn(`WaniKani ${method} ${path.split("?")[0]} → ${res.status}`);
      return { status: res.status, json, text };
    }
  }

  // Liens de pagination de WaniKani → nos routes.
  function rewrite(json) {
    const pages = json && json.pages;
    if (pages) for (const k of ["next_url", "previous_url"]) {
      if (typeof pages[k] === "string") pages[k] = pages[k].startsWith(WK_BASE) ? LOCAL_LINK + pages[k].slice(WK_BASE.length) : null;
    }
    return json;
  }

  // Réponse de WaniKani → réponse au navigateur.
  function relay(send, res, r) {
    if (r.network) return send(res, 504, { network: true, timeout: !!r.timeout, error: "WaniKani ne répond pas." });
    if (r.status >= 200 && r.status < 300) return send(res, r.status, rewrite(r.json) || {});
    const j = r.json || {};
    send(res, 502, {
      wk: r.status,
      error: typeof j.error === "string" ? j.error : String(r.text || "").slice(0, 300),
      code: j.code,
    });
  }

  // subjects?ids=… : on sert ce qu'on a en mémoire et on ne demande à WaniKani que le reste.
  async function subjectsByIds(st, idList) {
    const subjects = st.subjects;
    const ids = [...new Set(idList)];
    const t = now();
    const missing = ids.filter(id => { const c = subjects.get(id); return !c || t - c.at > SUBJECT_TTL_MS; });
    let url = missing.length ? "subjects?ids=" + missing.join(",") : null;
    while (url) {
      const r = await call(st, "GET", url);
      if (r.network || r.status !== 200 || !r.json) return r;
      for (const item of r.json.data || []) subjects.set(item.id, { item, at: now() });
      const next = r.json.pages && r.json.pages.next_url;
      url = next && next.startsWith(WK_BASE) ? next.slice(WK_BASE.length) : null;
    }
    while (subjects.size > SUBJECT_CACHE_MAX) subjects.delete(subjects.keys().next().value);
    const data = ids.map(id => subjects.get(id)).filter(Boolean).map(c => c.item);
    return { status: 200, json: {
      object: "collection", url: WK_BASE + "subjects", data_updated_at: null, total_count: data.length,
      pages: { per_page: MAX_IDS, next_url: null, previous_url: null }, data,
    } };
  }

  // Vérifie le chemin et les paramètres d'un GET. Renvoie le chemin à appeler, ou { error }.
  function checkGet(path, search) {
    const route = GET_ROUTES.find(r => r.re.test(path));
    if (!route) return { error: "chemin WaniKani non autorisé" };
    const params = new URLSearchParams(search);
    for (const [k, v] of params) {
      if (!route.params.includes(k) || !PARAM_VALUE.test(v)) return { error: "paramètre non autorisé : " + k };
    }
    const query = params.toString();
    return { path: path + (query ? "?" + query : ""), params };
  }

  // Le corps du POST est reconstruit : rien d'autre que ces trois nombres ne part chez WaniKani.
  function checkReview(body) {
    const r = body && body.review;
    if (!r || typeof r !== "object" || Array.isArray(r)) return null;
    const keys = ["assignment_id", "incorrect_meaning_answers", "incorrect_reading_answers"];
    if (Object.keys(r).some(k => !keys.includes(k))) return null;
    if (!Number.isInteger(r.assignment_id) || r.assignment_id <= 0) return null;
    if (!isCount(r.incorrect_meaning_answers) || !isCount(r.incorrect_reading_answers)) return null;
    return { review: { assignment_id: r.assignment_id, incorrect_meaning_answers: r.incorrect_meaning_answers, incorrect_reading_answers: r.incorrect_reading_answers } };
  }

  // La clé a-t-elle une permission (reviews:create, assignments:start) ? WaniKani ne donne aucun moyen de lire les
  // permissions d'une clé. On fait donc l'action sur l'assignment 0, qui n'existe pas : rien ne peut changer.
  // Sans la permission, WaniKani refuse avant de chercher l'item (401 / 403) ; avec, il répond que l'item n'existe
  // pas (404 / 422). Réponse gardée 10 minutes par clé (une nouvelle clé est revérifiée).
  const PROBES = {
    send: ["POST", "reviews", { review: { assignment_id: 0, incorrect_meaning_answers: 0, incorrect_reading_answers: 0 } }],
    start: ["PUT", "assignments/0/start", {}],
  };
  async function canDo(st, what) {
    const got = st.can[what];
    if (got && now() - got.at < 10 * 60e3) return got.value;
    const r = await call(st, ...PROBES[what]);
    if (r.network) return { network: true };
    const j = r.json || {}, why = typeof j.error === "string" ? j.error : String(r.text || "").slice(0, 300);
    const value = r.status === 401 || r.status === 403 ? { ok: false, wk: r.status, error: why }
      : r.status === 404 || r.status === 422 ? { ok: true }
      : { ok: false, wk: r.status, error: why, unknown: true };   // réponse inattendue : on ne conclut pas
    if (!value.unknown) st.can[what] = { at: now(), value };
    return value;
  }

  // Route /api/wk/… d'un utilisateur connecté. `http` : { send, readJson } de src/http.js.
  async function handle(req, res, user, { send, readJson }) {
    const [pathname, search = ""] = req.url.split("?");
    const key = String(keyOf(user) || "").trim();
    const why = key ? "" : "Pas de clé WaniKani sur ton compte : ajoute-la dans Réglages → WaniKani.";

    if (pathname === "/api/wk/status") {
      if (req.method !== "GET") return send(res, 405, { error: "méthode non permise" });
      return send(res, 200, { enabled: !why, reason: why });
    }
    const probe = { "/api/wk/can-send": "send", "/api/wk/can-start": "start" }[pathname];
    if (probe) {
      if (req.method !== "GET") return send(res, 405, { error: "méthode non permise" });
      if (why) return send(res, 503, { disabled: true, error: why });
      const v = await canDo(stateOf(key), probe);
      return v.network ? send(res, 504, { network: true, error: "WaniKani ne répond pas." }) : send(res, 200, v);
    }
    if (!pathname.startsWith(LOCAL_BASE)) return send(res, 404, { error: "introuvable" });
    if (why) return send(res, 503, { disabled: true, error: why });
    const path = pathname.slice(LOCAL_BASE.length);
    const st = stateOf(key);

    if (path === "reviews") {
      if (req.method !== "POST") return send(res, 405, { error: "méthode non permise" });
      // readJson appelle la suite plus tard : on la rattache à la promesse, pour que server.js voie ses erreurs.
      return new Promise((resolve, reject) => readJson(req, res, body => {
        const review = checkReview(body);
        if (!review) return resolve(send(res, 400, { error: "review invalide : { review: { assignment_id, incorrect_meaning_answers, incorrect_reading_answers } }" }));
        call(st, "POST", "reviews", review).then(r => relay(send, res, r)).then(resolve, reject);
      }));
    }

    // Leçon faite : rien d'autre que l'identifiant ne part chez WaniKani (pas de started_at : WaniKani met l'heure).
    const start = path.match(/^assignments\/(\d{1,12})\/start$/);
    if (start) {
      if (req.method !== "PUT") return send(res, 405, { error: "méthode non permise" });
      if (search) return send(res, 400, { error: "paramètre non autorisé" });
      return new Promise((resolve, reject) => readJson(req, res, body => {
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length || +start[1] <= 0)
          return resolve(send(res, 400, { error: "leçon invalide : PUT assignments/:id/start, corps {}" }));
        call(st, "PUT", "assignments/" + +start[1] + "/start", {}).then(r => relay(send, res, r)).then(resolve, reject);
      }));
    }

    if (req.method !== "GET") return send(res, 405, { error: "méthode non permise" });
    if (search.length > 9000) return send(res, 400, { error: "requête trop longue" });
    const got = checkGet(path, search);
    if (got.error) return send(res, 404, { error: got.error });

    // subjects?ids=… seul : cache.
    const keys = [...got.params.keys()];
    if (path === "subjects" && keys.length === 1 && keys[0] === "ids") {
      const ids = got.params.get("ids").split(",").map(Number);
      if (!ids.length || ids.length > MAX_IDS || ids.some(n => !Number.isInteger(n) || n <= 0)) return send(res, 400, { error: "ids invalides" });
      return relay(send, res, await subjectsByIds(st, ids));
    }
    relay(send, res, await call(st, "GET", got.path));
  }

  return { handle };
}

module.exports = { createWanikani, WK_BASE };
