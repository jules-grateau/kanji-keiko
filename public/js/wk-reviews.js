// Reviews WaniKani, deux modes :
// - au clavier : plusieurs cartes à la fois, sens (anglais) et lecture à taper sur la même carte ;
// - en glissant (téléphone) : une question par carte, sens ou lecture ; on touche pour voir la réponse et on se note
//   (droite = bon, gauche = faute, haut = fiche de l'item). Voir « Mode Glisser » plus bas.
// Écran #wkr de index.html, style dans css/wk-reviews.css. Conversion romaji → kana : js/vendor/wanakana.min.js.
// Départ : un choix par écran (reviews ou leçons, mode, combien, ordre), puis un résumé « comme la dernière fois ».
//
// Leçons : chaque item nouveau est présenté par sa fiche complète (rien de caché), l'un après l'autre ; puis un
// quiz sur ces items, dans le mode choisi (au clavier ou en glissant). Une erreur fait revenir la carte et ne compte
// pour rien. Entre les fiches et le quiz, on peut écrire les mots en kanji (js/write-words.js). Un item réussi est commencé sur WaniKani (PUT assignments/:id/start, permission assignments:start) :
// il passe en Apprentice 1, et ça ne s'annule pas. Même file d'attente que les reviews (`start: true`).
//
// Tout passe par le serveur (api/wk/…, voir src/wanikani.js), qui appelle WaniKani avec la clé de Réglages → WaniKani,
// lue dans les réglages du compte : la page ne l'envoie pas. Pour enregistrer des reviews, la clé doit avoir la
// permission reviews:create ; pour les leçons, assignments:start.
//
// Déroulé au clavier :
// - `size` cartes affichées ; une carte dont tous les champs ont reçu une réponse part et est remplacée aussitôt.
// - Carte avec une erreur : elle part aussi, et revient `gap` cartes plus loin ; le champ déjà juste y affiche
//   « déjà bon ✓ » sans montrer la réponse. Sans Échap, une erreur reste une erreur.
// - Échap annule la dernière réponse, même si sa carte vient de partir (au doigt : toucher la réponse rouge).
//   Une carte finie sans erreur, elle, est définitive : sa review peut partir tout de suite.
// - Jamais en même temps un kanji et un mot qui le contient (l'un donnerait la réponse de l'autre).
//
// Envoi (toujours, sauf en démo) : une review par item, quand tous ses champs sont justes, avec le total
// des erreurs de la séance. Elle attend dans une file (localStorage, survit à un rechargement) jusqu'à ce que
// WaniKani réponde. Un envoi resté sans réponse a pu aboutir : on relit l'assignment avant de renvoyer.
// Sur un 422, on relit aussi l'assignment : plus disponible = déjà fait ; sinon on montre le motif de WaniKani.
//
// Son : la prononciation des mots (pronunciation_audios de WaniKani, fichiers publics lus directement par le
// navigateur, sans clé). Elle part toute seule quand la lecture d'un mot est jugée (clavier), quand sa carte lecture
// est retournée (glisser) et à l'arrivée sur la fiche d'un mot (leçon) ; 🔊 pour réécouter ; « Son » / « Muet » pour couper.
//
// Ces reviews ne touchent pas à la progression d'écriture (progress, settings…) et ne sont pas synchronisées.

(() => {
"use strict";

const API = "api/wk/v2/";
const KEY_PENDING = "kk-wkr-pending";   // reviews pas encore enregistrées sur WaniKani
const KEY_REFUSED = "kk-wkr-refused";   // reviews refusées par WaniKani, avec le motif
const KEY_OPT = "kk-wkr-options";       // réglages de l'écran, sur cet appareil
const KEY_SOUND = "kk-wkr-sound";       // son coupé ou non, sur cet appareil
const SEND_RETRY_MS = 30000;            // nouvel essai d'envoi tant que WaniKani ou le réseau ne répond pas

const KIND = { radical: "Radical", kanji: "Kanji", vocabulary: "Vocabulaire", kana_vocabulary: "Vocabulaire kana" };
const STG = ["Leçon", "Apprentice 1", "Apprentice 2", "Apprentice 3", "Apprentice 4", "Guru 1", "Guru 2", "Master", "Enlightened", "Burned"];

const S = {
  queue: [], tiles: [], demo: false, lesson: false, lz: null, lzAll: [], level: 0, rounds: 0, goal: 0, given: 0,
  log: [], last: null, back: [], passed: 0, seen: [], ms: 0, sent: 0, old: [], pool: new Map(),
};
let pending = load(KEY_PENDING, []);
let refused = load(KEY_REFUSED, []);
let wkrStatus = { known: false, enabled: false, reason: "", available: null, lessons: null };
let sending = false, sendErr = "", retryTimer = null, clockTimer = null, pauseTimer = null;

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const part = id => ["wkrHome", "wkrLz", "wkrReady", "wkrWrite", "wkrPlay", "wkrSw", "wkrDone"].forEach(x => setHidden(x, x !== id));
const onScreen = () => !$("wkr").classList.contains("hide");
const visible = id => onScreen() && !$(id).classList.contains("hide");
const playing = () => visible("wkrPlay");                      // séance au clavier
const inPlay = () => playing() || visible("wkrSw");            // séance, l'un ou l'autre mode
const qs = it => it.readings.length && it.type !== "kana_vocabulary" ? ["m", "r"] : ["m"];   // questions d'un item

// ---------- API (par le serveur) ----------

// Messages selon le code HTTP renvoyé par WaniKani (le serveur le transmet dans `wk`).
const WK_MSG = {
  401: "WaniKani refuse ta clé (Réglages → WaniKani) : supprimée ou mal copiée.",
  403: "Ta clé WaniKani n'a pas le droit de faire ça. Sur wanikani.com → Settings → API Tokens, crée une clé avec la permission reviews:create, puis remplace l'ancienne dans Réglages → WaniKani.",
  404: "WaniKani ne trouve pas cet item.",
  422: "WaniKani a refusé cette review.",
  429: "Trop de requêtes vers WaniKani (60 par minute). Nouvel essai dans une minute.",
};

// Erreur avec ce qu'il faut savoir pour décider : status (code WaniKani, 0 = réseau), why (motif exact de
// WaniKani), unsure (la requête a pu aboutir), retry (réessayer plus tard a du sens).
function wkrError(message, info) { return Object.assign(new Error(message), { status: 0, why: "", unsure: false, retry: false }, info); }

async function api(path, opt = {}, tries = 0) {
  const url = path.startsWith("api/") ? path : API + path;
  let r;
  try {
    r = await fetch(url, { ...opt, headers: opt.body ? { "Content-Type": "application/json" } : {}, cache: "no-store", credentials: "same-origin" });
  } catch (e) {
    throw wkrError("Le serveur Kanji Keiko est injoignable. Vérifie ta connexion.", { unsure: true, retry: true, network: true });
  }
  let j = null;
  try { j = await r.json(); } catch (e) {}
  if (r.ok) return j;
  j = j || {};
  if (r.status === 401) throw wkrError("Ta session Kanji Keiko a expiré : recharge la page pour te reconnecter.", { session: true });
  if (r.status === 503 && j.disabled) throw wkrError(j.error, { disabled: true });
  if (r.status === 504) throw wkrError("WaniKani ne répond pas. Nouvel essai bientôt.", { unsure: true, retry: true, network: true });
  if (r.status === 502 && j.wk) {
    // Le serveur a déjà attendu et réessayé un 429 ; pour une lecture, on retente encore un peu plus tard.
    if (j.wk === 429 && !opt.body && tries < 2) { await sleep(20000); return api(path, opt, tries + 1); }
    throw wkrError(WK_MSG[j.wk] || "WaniKani a répondu par une erreur " + j.wk + ".", {
      status: j.wk, why: j.error || "", unsure: j.wk >= 500, retry: j.wk === 429 || j.wk >= 500,
    });
  }
  // Erreur de notre serveur (pas de WaniKani). Un 500 a pu arriver après l'appel à WaniKani.
  throw wkrError("Le serveur a répondu par une erreur " + r.status + (j.error ? " : " + j.error : "") + ".", {
    status: r.status, ours: true, why: j.error || "", unsure: r.status >= 500, retry: r.status >= 500,
  });
}

// Toutes les pages d'une collection (les liens next_url pointent vers notre serveur).
async function all(path) {
  let out = [], u = path;
  while (u) { const j = await api(u); out = out.concat(j.data); u = j.pages && j.pages.next_url; }
  return out;
}
async function byIds(path, key, ids) {
  let out = [];
  for (let i = 0; i < ids.length; i += 200) out = out.concat(await all(path + "?" + key + "=" + ids.slice(i, i + 200).join(",")));
  return out;
}

// `what` : "review" (à revoir) ou "lessons" (leçons à faire). Renvoie les items, prêts pour l'écran.
async function loadQueue(what = "review") {
  const user = (await api("user")).data;
  S.level = user.level;
  if (user.current_vacation_started_at)
    throw new Error("Ton compte WaniKani est en mode vacances : il refuse les reviews et les leçons. Désactive-le dans tes réglages WaniKani.");
  const max = user.subscription ? user.subscription.max_level_granted : 60;
  const waiting = new Set(pending.map(p => p.assignment_id));
  const as = (await all("assignments?immediately_available_for_" + what + "=true")).filter(a => !waiting.has(a.id) && !a.data.hidden);
  if (!as.length) return [];
  const ids = as.map(a => a.data.subject_id);
  const [subs, mats] = await Promise.all([byIds("subjects", "ids", ids), byIds("study_materials", "subject_ids", ids)]);
  S.pool = new Map();
  const sm = new Map(subs.map(s => [s.id, s])), mm = new Map(mats.map(m => [m.data.subject_id, m.data]));
  subs.forEach(x => S.pool.set(x.id, conv(x)));
  return as.filter(a => sm.has(a.data.subject_id)).map(a => {
    const i = S.pool.get(a.data.subject_id), my = mm.get(i.id) || {}, syn = my.meaning_synonyms || [];
    return Object.assign(i, { aid: a.id, stage: a.data.srs_stage, extra: i.extra.concat(syn), syn, mn: my.meaning_note || "", rn: my.reading_note || "" });
  }).filter(i => i.level <= max);
}

// Subject WaniKani → ce que l'écran utilise.
function conv(s) {
  const d = s.data, aux = d.auxiliary_meanings || [], img = (d.character_images || []).find(i => i.content_type === "image/svg+xml");
  return {
    id: s.id, type: s.object, level: d.level, chars: d.characters, img: img && img.url,
    meanings: d.meanings.filter(m => m.accepted_answer).sort((x, y) => y.primary - x.primary).map(m => m.meaning),
    extra: aux.filter(m => m.type === "whitelist").map(m => m.meaning),
    black: aux.filter(m => m.type === "blacklist").map(m => m.meaning),
    readings: (d.readings || []).slice().sort((x, y) => y.primary - x.primary).map(r => ({ r: r.reading, t: r.type, ok: r.accepted_answer })),
    parts: d.component_subject_ids || [], sim: d.visually_similar_subject_ids || [], am: d.amalgamation_subject_ids || [],
    mm: d.meaning_mnemonic, rm: d.reading_mnemonic, mh: d.meaning_hint || "", rh: d.reading_hint || "",
    ctx: d.context_sentences || [], pos: d.parts_of_speech || [], syn: [], mn: "", rn: "", lp: d.lesson_position || 0,
    au: voices(d.pronunciation_audios, d.readings),
  };
}

// Prononciations d'un mot : une par voix (homme, femme…), pour la lecture principale, dans un format que le
// navigateur sait lire (mp3 d'abord).
function voices(list, readings) {
  if (!list || !list.length) return [];
  const main = ((readings || []).find(r => r.primary) || {}).reading;
  const mine = list.filter(a => a.metadata && a.metadata.pronunciation === main);
  const probe = document.createElement("audio"), ok = t => !!probe.canPlayType(t);
  const by = new Map();
  for (const a of mine.length ? mine : list) {
    const v = a.metadata ? a.metadata.voice_actor_id : 0, had = by.get(v);
    const rank = t => ["audio/mpeg", "audio/ogg", "audio/webm"].indexOf(t);
    if (!ok(a.content_type) || rank(a.content_type) < 0) continue;
    if (!had || rank(a.content_type) < rank(had.content_type)) by.set(v, a);
  }
  return [...by.values()].map(a => ({ url: a.url, type: a.content_type, g: a.metadata && a.metadata.gender }));
}

function demo() {
  const k = (id, c, m, rs, parts = []) => ({ id, type: "kanji", chars: c, meanings: m, readings: rs.map(([r, t, ok]) => ({ r, t, ok })), parts });
  const v = (id, c, m, r, p) => ({ id, type: "vocabulary", chars: c, meanings: m, readings: [{ r, ok: true }], parts: p });
  return [
    k(13, "沼", ["Bog", "Swamp"], [["しょう", "onyomi", false], ["ぬま", "kunyomi", true]], [80, 81, 82]),
    k(14, "招", ["Beckon"], [["しょう", "onyomi", true], ["まね", "kunyomi", false]], [83, 81, 82]),
    v(1, "乱れる", ["To Be Disordered", "To Be Disturbed"], "みだれる", [90]), v(2, "乱す", ["To Disturb", "To Put Out Of Order"], "みだす", [90]),
    v(3, "混乱", ["Confusion", "Chaos"], "こんらん", [90, 91]), k(4, "旅", ["Trip", "Travel"], [["りょ", "onyomi", true], ["たび", "kunyomi", false]]),
    k(5, "客", ["Guest", "Customer"], [["きゃく", "onyomi", true]]), { id: 6, type: "radical", chars: "氵", meanings: ["Water"], readings: [], parts: [] },
    v(7, "増える", ["To Increase"], "ふえる", [92]), v(8, "増やす", ["To Increase Something", "To Increase"], "ふやす", [92]),
    k(9, "泊", ["Overnight", "Stay Overnight"], [["はく", "onyomi", true], ["と", "kunyomi", false]]), v(10, "案内", ["Guidance", "Information"], "あんない", [93, 94]),
    v(11, "予約", ["Reservation"], "よやく", [95, 96]), { id: 12, type: "radical", chars: "宀", meanings: ["Roof"], readings: [], parts: [] },
  ].map((i, n) => ({ level: 1, stage: 3, extra: [], black: [], sim: [], am: [], syn: [], ctx: [], pos: [], lp: n, ...i }));
}

// ---------- Choix des items ----------

const RANK = { radical: 0, kanji: 1, vocabulary: 2, kana_vocabulary: 2 };
// Leçons dans l'ordre de WaniKani : niveau, puis radicaux, kanji, mots, puis leur place dans le niveau.
const lessonOrder = q => q.sort((a, b) => a.level - b.level || RANK[a.type] - RANK[b.type] || a.lp - b.lp);

function arrange(q, order) {
  shuffle(q);
  if (order === "level") q.sort((a, b) => (b.level === S.level) - (a.level === S.level) || RANK[a.type] - RANK[b.type]);
  if (order === "near") {   // les mots qui partagent un kanji, ensemble
    const by = new Map();
    q.forEach(i => i.parts.forEach(p => by.set(p, (by.get(p) || []).concat(i))));
    const seen = new Set(), out = [], solo = [];
    for (const i of q) {
      if (seen.has(i)) continue;
      const g = [i];
      seen.add(i);
      if (i.type === "vocabulary") i.parts.forEach(p => by.get(p).forEach(j => { if (!seen.has(j) && j.type === "vocabulary") { seen.add(j); g.push(j); } }));
      (g.length > 1 ? out : solo).push(...g);
    }
    q = out.concat(solo);
  }
  return q;
}

// Prochain item de la file qui n'est ni un composant ni un composé d'une carte affichée (ou en cours).
function take(on = S.tiles.filter(Boolean).map(t => t.it)) {
  const i = S.queue.findIndex(c => !on.some(x => x.parts.includes(c.id) || c.parts.includes(x.id)));
  return i < 0 ? null : S.queue.splice(i, 1)[0];
}

// ---------- Correction ----------

const norm = s => s.normalize("NFKC").toLowerCase().replace(/[-_/]/g, " ").replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
function lev(a, b) {
  let p = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const c = [i];
    for (let j = 1; j <= b.length; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1]));
    p = c;
  }
  return p[b.length];
}
const tol = n => n < 4 ? 0 : n < 6 ? 1 : n < 8 ? 2 : 2 + Math.floor(n / 7);   // fautes de frappe tolérées selon la longueur
const hira = s => wanakana.toHiragana(wanakana.toKana(s.normalize("NFKC").toLowerCase().replace(/\s/g, "")));
const yomi = t => ({ onyomi: "on (音読み)", kunyomi: "kun (訓読み)", nanori: "nanori (名乗り)" }[t] || "");

// { r: "ok" | "no" | "again", msg, v } ; "again" = ni juste ni faux, on redemande (rien n'est compté).
function judge(it, k, raw) {
  if (k === "m") {
    const a = norm(raw), ok = it.meanings.concat(it.extra).map(norm);
    if (wanakana.isJapanese(raw.trim())) return { r: "again", msg: "Ici c'est le sens, en anglais." };
    if (ok.includes(a)) return { r: "ok" };
    if (it.black.map(norm).includes(a)) return { r: "no" };
    if (it.readings.some(x => x.ok && wanakana.toHiragana(a.replace(/ /g, "")) === hira(x.r))) return { r: "again", msg: "Ça, c'est la lecture. Ici c'est le sens." };
    const near = ok.find(m => /\d/.test(m + a) ? false : lev(a, m) <= tol(m.length));
    return near ? { r: "ok", msg: "Accepté, à une faute près" } : { r: "no" };
  }
  const a = hira(raw);
  if (!wanakana.isKana(a)) return { r: "again", msg: "Il reste des lettres non converties en kana." };
  if (it.readings.some(x => x.ok && hira(x.r) === a)) return { r: "ok", v: a };
  const alt = it.readings.find(x => hira(x.r) === a);
  if (alt) {   // lecture valide, mais pas celle que WaniKani attend : avertir sans compter d'erreur
    const w = it.readings.find(x => x.ok);
    return { r: "again", msg: "Lecture juste, mais WaniKani attend " + (w.t !== alt.t ? "la lecture " + yomi(w.t) : "une autre lecture") + "." };
  }
  return { r: "no", v: a };
}

// ---------- Grille ----------

function show(id) {
  part(id);
  scrollTo(0, 0);
}

function newRound() {
  clearInterval(pauseTimer);
  S.swipe = $("wkrHow").value === "swipe";
  S.on = true;
  S.goal = S.lesson ? S.queue.length : Math.min(+$("wkrGoal").value, S.queue.length);
  S.given = 0; S.log = []; S.last = null; S.undos = []; S.back = []; S.passed = 0; S.seen = []; S.ms = 0;
  S.tiles = Array(S.swipe ? 0 : +$("wkrSize").value).fill(null);
  $("wkrGrid").replaceChildren(...S.tiles.map(() => el("div", "wkr-slot")));
  $("wkrRecentList").replaceChildren();
  setHidden("wkrRecent", true);
  lastMsg("");
  S.sent = 0; S.old = []; S.startedAt = Date.now();
  renderSound();
  renderSendState();
  if (S.swipe) {
    swReset();
    show("wkrSw");
    swNext();
  } else {
    show("wkrPlay");
    refill();
    focusNext(null);
  }
  status();
  clock();
}
const lastMsg = m => { $("wkrLast").textContent = m; $("wkrSwMode").dataset.last = m; renderSwMode(); };

// Place libre : d'abord une carte ratée arrivée à échéance, sinon une nouvelle.
function refill() {
  S.tiles.forEach((t, i) => {
    if (t) return;
    let n = null;
    const d = S.back.findIndex(b => b.due <= S.passed), it = d < 0 && S.given < S.goal ? take() : null;
    if (d >= 0) n = S.back.splice(d, 1)[0];
    else if (it) { n = { it, miss: { m: 0, r: 0 }, good: {}, wrong: [], f: {} }; S.given++; S.seen.push(n); }
    put(i, n);
  });
  // Plus rien de nouveau et grille vide : on ne fait pas attendre les cartes ratées.
  if (S.tiles.every(x => !x) && S.back.length) S.tiles.forEach((_, i) => put(i, S.back.shift() || null));
}

function put(i, t) {
  S.tiles[i] = t;
  const slot = $("wkrGrid").children[i];
  if (!t) return slot.replaceChildren();
  t.out = false;
  t.slot = i;
  slot.replaceChildren(build(t));
  t.box.classList.add("wkr-in");
}

function build(t) {
  const it = t.it, box = t.box = el("article", "wkr-tile wkr-" + it.type);
  box.append(el("div", "wkr-kind", KIND[it.type]));
  const n = (it.chars || "").length, c = el("div", "wkr-char" + (n > 7 ? " wkr-xlong" : n > 4 ? " wkr-long" : ""));
  c.lang = "ja";
  if (it.chars) c.textContent = it.chars;
  else if (it.img) { const im = el("img"); im.src = it.img; im.alt = "radical"; c.append(im); }
  else c.textContent = "?";
  box.append(c);
  for (const k of it.readings.length && it.type !== "kana_vocabulary" ? ["m", "r"] : ["m"]) {
    const f = el("form", "wkr-f"), i = el("input"), note = el("div", "wkr-note");
    f.dataset.k = k;
    i.type = "text";
    i.placeholder = k === "m" ? "Sens (anglais)" : "Lecture";
    i.setAttribute("aria-label", i.placeholder + " de " + (it.chars || "ce radical"));
    Object.assign(i, { autocomplete: "off", spellcheck: false, autocapitalize: "none" });
    i.setAttribute("autocorrect", "off");
    if (k === "r") { i.lang = "ja"; wanakana.bind(i, { IMEMode: "toHiragana" }); }
    note.setAttribute("aria-live", "polite");
    f.append(i, note);
    box.append(f);
    const o = t.f[k] = { t, k, f, i, note, st: "open" };
    if (t.good[k]) { set(o, "ok"); f.classList.add("wkr-had"); i.placeholder = (k === "m" ? "Sens" : "Lecture") + " : déjà bon ✓"; }
    f.addEventListener("submit", e => { e.preventDefault(); submit(o); });
    i.addEventListener("input", () => { if (o.st === "bad") i.value = o.typed; });   // erreur affichée : texte figé, le clavier reste ouvert
    i.addEventListener("focus", () => fields().forEach(x => { if (x.t !== o.t && x.st === "bad") dismiss(x, true); }));
    i.addEventListener("pointerdown", e => {   // au doigt : toucher la réponse rouge l'annule
      if (e.pointerType === "touch" && (o.st === "bad" || o.st === "miss")) { e.preventDefault(); S.last = o; revert(); }
    });
  }
  return box;
}

const fields = () => S.tiles.filter(Boolean).flatMap(t => Object.values(t.f));
function set(o, st) {
  o.st = st;
  o.f.className = "wkr-f" + (st === "open" ? "" : " wkr-" + st);
  o.i.readOnly = st === "ok" || st === "miss";
  o.i.tabIndex = o.i.readOnly ? -1 : 0;
}

// Entrée dans un champ : juger la réponse, ou continuer après une erreur affichée.
// Le verdict ne se montre qu'une fois toute la carte répondue : le premier champ juste ou faux
// ne doit pas aider pour le second. D'ici là la réponse est « gardée » (wkr-held), sans rien compter.
function submit(o) {
  if (o.st === "bad") return dismiss(o);
  if (o.st !== "open" && o.st !== "held") return;
  const raw = o.i.value;
  if (!raw.trim()) return focusNext(o);
  const j = judge(o.t.it, o.k, raw);
  if (j.r === "again") {
    o.note.textContent = j.msg;
    o.f.classList.remove("wkr-shake");
    void o.f.offsetWidth;
    o.f.classList.add("wkr-shake");
    o.i.select();
    return;
  }
  if (o.k === "r") o.i.value = j.v;
  o.j = j;
  o.note.replaceChildren();
  const fs = Object.values(o.t.f), rest = fs.find(x => x !== o && x.st === "open");
  if (rest) {
    set(o, "held");
    S.last = o;
    S.undos = [];
    rest.i.focus();
    return;
  }
  const shown = fs.filter(x => x.st === "held").concat(o);
  shown.forEach(reveal);
  // Échap après la révélation : d'abord les réponses fausses (une faute de frappe sur le sens aussi),
  // la plus récente en premier, puis les justes.
  S.undos = shown.reverse().sort((a, b) => b.err - a.err);
  S.last = S.undos.shift();
  settle(o.t);
  const bad = fs.find(x => x.st === "bad");
  if (bad) bad.i.focus(); else focusNext(o);
  status();
}

// Montre le verdict d'une réponse et le compte.
function reveal(o) {
  const j = o.j, it = o.t.it;
  if (j.r === "ok") {
    o.err = false;
    o.t.good[o.k] = true;
    set(o, "ok");
    const x = o.k === "r" && it.type === "kanji" && it.readings.find(x => x.ok && hira(x.r) === j.v);
    o.note.textContent = j.msg ? j.msg + " : " + it.meanings[0] : x && x.t ? "Lecture " + yomi(x.t) : "";
    if (o.k === "r") listen(o.note, it);
    return;
  }
  o.t.miss[o.k]++;
  o.typed = o.i.value;
  o.err = true;
  o.t.wrong.push({ k: o.k, v: o.i.value.trim() });
  set(o, "bad");
  const good = o.k === "m" ? it.meanings.join(", ") : it.readings.filter(x => x.ok).map(x => x.r).join("、");
  o.note.append(el("b", "", good));
  if (o.k === "r" && it.type === "kanji") o.note.append(" " + yomi((it.readings.find(x => x.ok) || {}).t));
  if (o.k === "r") listen(o.note, it, true);
  const mn = o.k === "m" ? it.mm : it.rm;
  if (mn) {
    const d = el("details");
    d.append(Object.assign(el("summary", "", "Moyen mnémotechnique"), { tabIndex: -1 }), el("div", "", mn.replace(/<[^>]+>/g, "")));
    o.note.append(d);
  }
}

// L'erreur est actée ; la réponse reste lisible jusqu'au départ de la carte.
function dismiss(o, stay) {
  if (stay) set(o, "miss");
  else Object.values(o.t.f).forEach(x => { if (x.st === "bad") set(x, "miss"); });   // un seul Entrée pour toute la carte
  settle(o.t);
  if (!stay) focusNext(o);
}

// Échap : la dernière réponse n'a jamais existé.
function revert() {
  const l = S.last;
  if (l && l.st === "held") { S.last = null; return reopen(l); }   // réponse gardée, sans verdict : rien à décompter
  if (!l || l.t.end) { const a = fields().find(x => x.i === document.activeElement); if (a && a.st === "open") a.i.value = ""; return; }
  const t = l.t;
  S.last = null;
  while (S.undos && S.undos.length && !S.last) {   // Échap suivant : l'autre réponse révélée en même temps
    const n = S.undos.shift();
    if (n.t === t && n.st !== "open" && n.st !== "held") S.last = n;
  }
  if (l.err) { t.miss[l.k]--; t.wrong.splice(t.wrong.map(w => w.k).lastIndexOf(l.k), 1); } else t.good[l.k] = false;
  if (t.out) {   // la carte partait ou était déjà partie : on la ramène à sa place
    clearTimeout(t.timer);
    t.out = false;
    S.passed--;
    S.back = S.back.filter(x => x !== t);
    if (!S.tiles.includes(t)) {
      const c = S.tiles[t.slot];
      if (c && c.due != null) S.back.unshift(c);
      else if (c) { S.queue.unshift(c.it); S.given--; S.seen = S.seen.filter(x => x !== c); }
      S.tiles[t.slot] = t;
      $("wkrGrid").children[t.slot].replaceChildren(t.box);
    }
    t.box.querySelector(".wkr-seal")?.remove();
    if (t.chip) { t.chip.remove(); t.chip = null; setHidden("wkrRecent", !$("wkrRecentList").children.length); }
  }
  reopen(t.f[l.k]);
  status();
}
function reopen(o) {
  set(o, "open");
  o.i.value = "";
  o.i.placeholder = o.k === "m" ? "Sens (anglais)" : "Lecture";
  o.note.textContent = "Annulé, retape";
  o.i.focus();
}

// Au clavier : chaque carte partie va dans la bande « Dernières cartes » (la plus récente à gauche), d'où l'on
// ouvre sa fiche. Elle y reste toute la séance.
function addRecent(t, miss) {
  const b = el("button", "wkr-chip wkr-" + t.it.type + (miss ? " wkr-chip-ko" : "")), g = el("i", "", t.it.chars || "");
  b.type = "button";
  g.lang = "ja";
  if (!t.it.chars && t.it.img) { const im = el("img"); im.src = t.it.img; im.alt = "radical"; g.append(im); }
  b.append(g, el("b", "", miss ? "✗ " + miss : "✓"), el("u", "", "Voir"));
  b.setAttribute("aria-label", "Voir la fiche de " + (t.it.chars || t.it.meanings[0]) + (miss ? ", raté : " + miss : ", juste"));
  b.onclick = () => openSheet({ t, k: null });
  t.chip = b;
  $("wkrRecentList").prepend(b);
  setHidden("wkrRecent", false);
}

function focusNext(o) {
  const fs = fields(), n = fs.length, s = o ? fs.indexOf(o) : -1;
  for (let d = 1; d <= n; d++) { const x = fs[(s + d) % n]; if (x.st === "open" || x.st === "bad") { x.i.focus(); return; } }
}

// Tous les champs ont reçu une réponse : la carte part (finie, ou à revoir plus loin).
function settle(t) {
  const fs = Object.values(t.f);
  if (t.out || t.end || !fs.every(x => x.st === "ok" || x.st === "miss")) return;
  const ok = fs.every(x => x.st === "ok");
  t.out = true;
  S.passed++;
  const s = el("div", "wkr-seal" + (ok ? "" : " wkr-again"), ok ? "済" : "↻");
  s.title = ok ? "Terminé" : "Reviendra";
  t.box.append(s);
  addRecent(t, ok ? "" : fs.filter(x => x.st === "miss").map(x => x.k === "m" ? "sens" : "lecture").join(", "));
  if (ok) {
    t.end = true;
    S.log.push(t);
    queueReview(t);
  } else {
    t.due = S.passed + +$("wkrGap").value;
    S.back.push(t);
  }
  const log = S.log;
  t.timer = setTimeout(() => {
    if (log !== S.log || !playing()) return;
    const i = S.tiles.indexOf(t);
    if (i < 0) return;
    S.tiles[i] = null;
    refill();
    if (S.tiles.every(x => !x)) return end();
    if (!S.sheet && !fields().some(x => x.i === document.activeElement && (x.st === "open" || x.st === "bad"))) focusNext(null);
    status();
  }, ok ? 450 : 300);
}

function status() {
  const d = S.log.length, sw = S.swipe ? "wkrSw" : "wkr";
  $(sw + "Count").textContent = d + " / " + S.goal;
  $(sw + "Fill").style.width = 100 * d / S.goal + "%";
  stats();
}

// ---------- Chiffres ----------

const mmss = ms => { const s = Math.round(ms / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
const missed = t => t.miss.m + t.miss.r > 0;
const pct = (ok, n) => n ? Math.round(100 * ok / n) + " %" : "–";
// Réussite, comme WaniKani : par question (le sens et la lecture comptent chacun) ;
// une question ratée une fois dans la séance reste fausse, même réussie au retour de la carte.
function rate() {
  let ok = 0, n = 0;
  S.seen.forEach(t => Object.keys(t.f).forEach(k => { if (t.miss[k]) n++; else if (t.good[k]) { ok++; n++; } }));
  return pct(ok, n);
}
// Sans faute : par item, ce qui compte pour le SRS (une seule erreur et l'item ne monte pas).
function clean() {
  const j = S.seen.filter(t => t.end || missed(t));
  return pct(j.filter(t => !missed(t)).length, j.length);
}
const perMin = () => S.log.length && S.ms > 5000 ? (S.log.length / (S.ms / 60000)).toFixed(1).replace(".", ",") : "–";
// D'après le rythme en réponses justes, plus régulier que les cartes finies.
function eta() {
  let good = 0, left = 0, n = 0;
  S.seen.forEach(t => Object.keys(t.f).forEach(k => { n++; t.good[k] ? good++ : left++; }));
  if (good < 5 || S.ms < 10000) return "–";
  left += (S.goal - S.given) * n / S.seen.length;
  const m = left * S.ms / good / 60000;
  return m < 1 ? "< 1 min" : "≈ " + Math.round(m) + " min";
}
const dur = ms => {
  const m = Math.round(ms / 60000);
  return m < 1 ? "moins d'une minute" : m < 60 ? "environ " + m + " minute" + (m > 1 ? "s" : "")
    : "environ " + Math.floor(m / 60) + " h" + (m % 60 ? " " + String(m % 60).padStart(2, "0") : "");
};
const ICON = { "Réussite": "🎯", "Sans faute": "✓", "Temps": "⏱", "Items / min": "⚡", "Fin estimée": "🏁", "Erreurs": "✗" };   // décor (CSS ::before), hors du texte lu
function fillStats(id, rows) {
  $(id).replaceChildren(...rows.map(([a, b]) => {
    const d = el("div"), t = el("dt", "", a);
    t.dataset.i = ICON[a] || "";
    d.append(t, el("dd", "", b));
    return d;
  }));
}
function stats() {
  if (S.swipe) fillStats("wkrSwLive", [["Réussite", rate()], ["Sans faute", clean()], ["Temps", mmss(S.ms)]]);
  else fillStats("wkrLive", [["Réussite", rate()], ["Sans faute", clean()], ["Temps", mmss(S.ms)], ["Items / min", perMin()], ["Fin estimée", eta()]]);
}
// Chronomètre : il s'arrête quand l'onglet est caché.
function clock() {
  clearInterval(clockTimer);
  let last = Date.now();
  clockTimer = setInterval(() => {
    const n = Date.now();
    if (!inPlay()) return clearInterval(clockTimer);
    if (!document.hidden) S.ms += n - last;
    last = n;
    stats();
  }, 1000);
}

// Item fini (tout juste) : sa review part, sauf en démo. En leçon : l'item est commencé (rien sur les erreurs).
function queueReview(t) {
  if (S.demo) return;
  if (S.lesson) pending.push({ start: true, assignment_id: t.it.aid, label: t.it.chars || "radical " + t.it.meanings[0] });
  else pending.push({ assignment_id: t.it.aid, incorrect_meaning_answers: t.miss.m, incorrect_reading_answers: t.miss.r, label: t.it.chars || "radical " + t.it.meanings[0] });
  savePending();
  flush();
}

// ---------- Mode Glisser : une question par carte ----------
//
// Chaque item donne une carte « sens » et, s'il a une lecture, une carte « lecture » : les fautes sont comptées
// à part, comme sur WaniKani. Quelques items sont en cours à la fois (OPEN) et leurs cartes se mélangent, si bien
// que les deux cartes d'un item ne se suivent pas (sauf s'il ne reste que lui). Une carte ratée revient `gap`
// cartes plus loin. On touche pour voir la réponse, puis droite = bon, gauche = faute, haut = fiche de l'item ;
// au clavier : Espace, ← →, ↑. ↶ (ou Échap) annule le dernier choix. Un item fini attend le choix suivant
// (ou la sortie) pour partir : jusque-là ↶ peut encore l'annuler.

const OPEN = 4, FLY = 200, SWIPE_X = 80, SWIPE_UP = 70;

function swReset() {
  clearTimeout(S.endTimer);
  closeSheet();
  Object.assign(S, { open: [], wait: [], q: null, undo: null, toSend: null, recent: [], busy: false });
}

// Met un item de plus en cours. Faux s'il n'y en a plus (ou s'il faut attendre qu'un item en cours finisse).
function swOpenItem() {
  if (S.given >= S.goal || !S.queue.length) return false;
  const it = take(S.open.map(x => x.it)) || (S.open.length ? null : S.queue.shift());
  if (!it) return false;
  const t = { it, miss: { m: 0, r: 0 }, good: {}, wrong: [], f: {}, left: new Set(qs(it)) };
  qs(it).forEach(k => { t.f[k] = null; });   // les questions de l'item (les statistiques les comptent)
  S.given++;
  S.seen.push(t);
  S.open.push(t);
  return true;
}

// Prochaine carte : une carte ratée arrivée à échéance, sinon une question au hasard d'un autre item que les
// deux dernières cartes.
function swPick() {
  while (S.open.length < OPEN && swOpenItem());
  const waits = (t, k) => S.wait.some(w => w.t === t && w.k === k);
  const due = S.wait.filter(w => w.due <= S.passed);
  let c = S.open.flatMap(t => [...t.left].filter(k => !waits(t, k)).map(k => ({ t, k }))).concat(due);
  if (!c.length && swOpenItem()) return swPick();
  if (!c.length && S.wait.length) c = [S.wait.reduce((a, b) => a.due <= b.due ? a : b)];   // rien d'autre : on n'attend pas
  if (!c.length) return null;
  const fresh = c.filter(x => !S.recent.includes(x.t)), from = fresh.length ? fresh : c;
  const q = from.find(x => S.wait.includes(x)) || from[Math.random() * from.length | 0];
  const w = S.wait.includes(q) ? q : null;
  if (w) S.wait.splice(S.wait.indexOf(w), 1);
  return { t: q.t, k: q.k, shown: false, fromWait: w };
}

function swNext() {
  S.q = swPick();
  if (S.q) S.recent = [S.q.t].concat(S.recent.filter(x => x !== S.q.t)).slice(0, 2);
  swRender();
  if (!S.q) S.endTimer = setTimeout(end, S.undo ? 1500 : 0);   // un instant pour un dernier ↶
}

function swRender() {
  const q = S.q, st = $("wkrSwStack");
  const left = S.open.reduce((a, t) => a + t.left.size, 0) + S.queue.length * (S.given < S.goal ? 1 : 0);
  const under = left > 1 ? [el("div", "wkr-sw-card wkr-sw-under2"), el("div", "wkr-sw-card wkr-sw-under")] : [];
  under.forEach(u => u.setAttribute("aria-hidden", "true"));
  if (q) st.replaceChildren(...under, swCard(q));
  else {
    const f = el("div", "wkr-sw-card wkr-sw-fin");
    f.append(el("b", "", "Terminé"), el("span", "", "Le bilan arrive…"));
    st.replaceChildren(f);
  }
  $("wkrSwNo").disabled = $("wkrSwYes").disabled = !(q && q.shown);
  $("wkrSwUndo").disabled = !S.undo;
  const h = $("wkrSwHelp");
  h.replaceChildren();
  if (q && q.shown) h.append(el("span", "", "← faute · bon → · ↑ fiche"), el("span", "wkr-keys", " · au clavier : ← →, ↑, Échap pour annuler"));
  else if (q) h.append(el("span", "wkr-keys", "Au clavier : Espace pour retourner"));
  status();
}

function swCard(q) {
  const { t, k } = q, it = t.it, n = (it.chars || "").length;
  const c = el("article", "wkr-sw-card wkr-" + it.type + (q.shown ? " wkr-sw-shown" : ""));
  c.dataset.k = k;
  c.dataset.chars = it.chars || it.meanings[0];
  c.tabIndex = 0;
  c.setAttribute("aria-label", (k === "m" ? "Sens" : "Lecture") + " de " + (it.chars || "ce radical") + (q.shown ? "" : " : touche pour voir la réponse"));
  const head = el("div", "wkr-sw-head");
  const ch = el("div", "wkr-sw-char" + (n > 6 ? " wkr-xlong" : n > 3 ? " wkr-long" : ""));
  ch.lang = "ja";
  if (it.chars) ch.textContent = it.chars;
  else if (it.img) { const im = el("img"); im.src = it.img; im.alt = "radical"; ch.append(im); }
  head.append(el("span", "wkr-kind", KIND[it.type]), el("span", "wkr-sw-lv", "Niveau " + it.level + (STG[it.stage] ? " · " + STG[it.stage] : "")), ch,
    el("div", "wkr-sw-q wkr-sw-q-" + k, k === "m" ? "意味 · Sens ?" : "読み · Lecture ?"),
    el("div", "wkr-sw-stamp wkr-sw-ok", "Bon ✓"), el("div", "wkr-sw-stamp wkr-sw-ko", "Faute ✗"));
  c.append(head, q.shown ? swAnswer(q) : el("p", "wkr-sw-tap", "Touche pour voir la réponse"));
  swGestures(c, q);
  return c;
}

function swAnswer({ t, k }) {
  const it = t.it, a = el("div", "wkr-sw-ans");
  if (k === "m") {
    a.append(el("small", "", "Sens"), el("b", "", it.meanings[0]));
    const more = it.meanings.slice(1).concat(it.extra.filter(x => !it.syn.includes(x)));
    const line = [more.join(", "), it.syn.length ? "tes synonymes : " + it.syn.join(", ") : ""].filter(Boolean).join(" · ");
    if (line) a.append(el("span", "", line));
  } else {
    const ok = it.readings.filter(r => r.ok), other = it.readings.filter(r => !r.ok);
    const b = el("b", "", ok.map(r => r.r).join("、"));
    b.lang = "ja";
    const s = soundBtn(it, "wkr-snd-lg");
    if (s) b.append(s);
    a.append(el("small", "", it.type === "kanji" && ok[0] && ok[0].t ? "Lecture attendue · " + yomi(ok[0].t) : "Lecture"), b);
    if (other.length) {
      const o = el("span", "", other.map(r => (r.t ? yomi(r.t).split(" ")[0] + " : " : "") + r.r).join(" · "));
      o.lang = "ja";
      a.append(o);
    }
  }
  a.append(el("p", "wkr-sw-up", "↑ glisse vers le haut pour la fiche"));
  return a;
}

// Toucher : retourner. Glisser : à droite bon, à gauche faute (carte retournée), vers le haut la fiche.
function swGestures(c, q) {
  let p = null;
  const reset = () => { c.style.transition = ""; c.style.transform = ""; c.style.removeProperty("--wkr-sw-ok"); c.style.removeProperty("--wkr-sw-ko"); };
  c.addEventListener("pointerdown", e => {
    if (S.busy || e.button > 0 || e.target.closest(".wkr-snd")) return;   // 🔊 : un bouton, pas un geste
    p = { x: e.clientX, y: e.clientY, id: e.pointerId };
    try { c.setPointerCapture(e.pointerId); } catch (x) {}
    c.style.transition = "none";
  });
  c.addEventListener("pointermove", e => {
    if (!p || e.pointerId !== p.id) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (q.shown && Math.abs(dx) > Math.abs(dy)) {
      c.style.transform = "translateX(" + dx + "px) rotate(" + dx / 18 + "deg)";
      c.style.setProperty("--wkr-sw-ok", Math.max(0, Math.min(1, dx / SWIPE_X)));
      c.style.setProperty("--wkr-sw-ko", Math.max(0, Math.min(1, -dx / SWIPE_X)));
    } else if (dy < 0) c.style.transform = "translateY(" + dy / 2.5 + "px)";
  });
  c.addEventListener("pointerup", e => {
    if (!p || e.pointerId !== p.id) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p = null;
    if (q.shown && Math.abs(dx) > Math.abs(dy) && Math.abs(dx) >= SWIPE_X) return swGrade(dx > 0);
    reset();
    if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return swFlip();
    if (-dy >= SWIPE_UP && -dy > Math.abs(dx)) return q.shown ? openSheet() : swFlip();
  });
  c.addEventListener("pointercancel", () => { p = null; reset(); });
}

function swFlip() {
  if (!S.q || S.q.shown || S.busy) return;
  S.q.shown = true;
  swRender();
  const c = $("wkrSwStack").lastElementChild;
  if (S.q.k === "r") autoSay(S.q.t.it, c.querySelector(".wkr-snd"));
  c.classList.add("wkr-sw-flip");
  c.focus({ preventScroll: true });
}

function swGrade(ok) {
  const q = S.q;
  if (!q || !q.shown || S.busy) return;
  swCommit();   // l'item fini juste avant part maintenant
  const { t, k } = q;
  S.undo = { q, ok, recent: S.recent.slice(), done: false };
  S.passed++;
  if (ok) {
    t.left.delete(k);
    t.good[k] = true;
    if (!t.left.size) {
      t.end = true;
      S.log.push(t);
      S.open.splice(S.open.indexOf(t), 1);
      S.undo.done = true;
      S.toSend = t;
    }
  } else {
    t.miss[k]++;
    t.wrong.push({ k, v: "" });
    S.wait.push({ t, k, due: S.passed + +$("wkrGap").value });
  }
  const c = $("wkrSwStack").lastElementChild;
  S.busy = true;
  c.style.transition = "";
  c.style.transform = "";
  c.classList.add(ok ? "wkr-sw-out-r" : "wkr-sw-out-l");
  status();
  setTimeout(() => { S.busy = false; if (visible("wkrSw")) swNext(); }, FLY);
}

// ↶ : le dernier choix n'a jamais eu lieu ; sa carte revient, retournée.
function swUndo() {
  const u = S.undo;
  if (!u || S.busy) return;
  S.undo = null;
  clearTimeout(S.endTimer);
  if (S.q && S.q.fromWait) S.wait.push(S.q.fromWait);   // la carte affichée n'a pas été jouée : elle reprend sa place
  const { t, k } = u.q;
  S.passed--;
  if (u.ok) {
    t.left.add(k);
    t.good[k] = false;
    if (u.done) { t.end = false; S.log.splice(S.log.indexOf(t), 1); S.open.push(t); S.toSend = null; }
  } else {
    t.miss[k]--;
    t.wrong.splice(t.wrong.map(w => w.k).lastIndexOf(k), 1);
    S.wait = S.wait.filter(w => !(w.t === t && w.k === k));
  }
  S.recent = u.recent;
  S.q = { t, k, shown: true, fromWait: null };
  swRender();
  $("wkrSwStack").lastElementChild.focus({ preventScroll: true });
}

// L'item fini attendait un éventuel ↶ : sa review part.
function swCommit() {
  const t = S.toSend;
  if (!t) return;
  S.toSend = null;
  if (S.undo && S.undo.q.t === t) S.undo = null;
  queueReview(t);
}

function renderSwMode() {
  const m = $("wkrSwMode");
  m.textContent = [m.dataset.counts, m.dataset.last].filter(Boolean).join(" · ");
}

// ---------- Fiche de l'item (glisser vers le haut), à la WaniKani ----------
// Comme sur WaniKani, ce qui touche une question pas encore passée (le sens ou la lecture) reste caché.

const MARK = { radical: "wkr-m-rad", kanji: "wkr-m-kan", vocabulary: "wkr-m-voc", reading: "wkr-m-rd", meaning: "wkr-m-mean", ja: "" };
// Texte WaniKani (balises <radical>, <kanji>, <reading>…) → éléments, sans jamais interpréter d'autre HTML.
function rich(html, cls) {
  const src = new DOMParser().parseFromString("<body>" + html, "text/html").body, out = el("p", cls);
  const walk = (from, to) => from.childNodes.forEach(n => {
    if (n.nodeType === 3) return to.append(n.textContent);
    if (n.nodeType !== 1) return;
    const name = n.nodeName.toLowerCase();
    if (name in MARK) { const x = el("span", MARK[name]); if (name === "ja") x.lang = "ja"; walk(n, x); to.append(x); }
    else walk(n, to);
  });
  walk(src, out);
  return out;
}

// `q` : { t, k } ; k = la question en cours (en glissant), null = carte finie (au clavier : tout est passé).
function openSheet(q = S.q) {
  if (!q || (q.k && !q.shown)) return;
  if (!S.sheet) S.sheetFrom = document.activeElement;
  S.sheet = q;
  swSheet(q);
  setHidden("wkrSheetBg", false);
  setHidden("wkrSheet", false);
  $("wkrSheet").scrollTop = 0;
  $("wkrSheet").focus({ preventScroll: true });
  const it = q.t.it;
  need(it.parts.concat(it.am.slice(0, 12))).then(() => { if (S.sheet === q) swSheet(q); }).catch(() => {});
}
function closeSheet() {
  const was = S.sheet;
  S.sheet = null;
  setHidden("wkrSheetBg", true);
  setHidden("wkrSheet", true);
  if (!was) return;
  if (visible("wkrSw")) { const c = $("wkrSwStack").lastElementChild; if (c) c.focus({ preventScroll: true }); }
  else if (S.sheetFrom && S.sheetFrom.isConnected) S.sheetFrom.focus({ preventScroll: true });
}

function swSheet({ t, k }) {
  const { hd, body } = sheetParts(t, k);
  const close = el("button", "ghost wkr-sheet-close", "Fermer"), x = el("button", "link wkr-sheet-x", "Fermer · Échap");
  close.type = x.type = "button";
  close.onclick = x.onclick = closeSheet;
  $("wkrSheet").replaceChildren(el("div", "wkr-sheet-grab"), x, hd, body, close);
}

// Contenu de la fiche : en-tête et corps. `all` : tout montrer (leçon : l'item est présenté en entier).
function sheetParts(t, k, all) {
  const it = t.it, hasR = qs(it).includes("r");
  const passed = x => all || x === k || !!t.good[x] || t.miss[x] > 0 || (t.f[x] && t.f[x].st && t.f[x].st !== "open" && t.f[x].st !== "held");
  const M = passed("m"), R = hasR && passed("r");
  // Titres : « Sens » / « Lecture(s) » en pastille claire / sombre, ce qui s'y rattache avec un filet (comme WaniKani).
  const head = t => /^Sens$/.test(t) ? "wkr-h wkr-h-m" : /^Lectures?$/.test(t) ? "wkr-h wkr-h-r"
    : / · sens$/.test(t) ? "wkr-hl wkr-h-m" : / · lecture$/.test(t) ? "wkr-hl wkr-h-r" : "";
  const sec = (title, ...kids) => { const d = el("section"); d.append(el("h4", head(title), title), ...kids.filter(Boolean)); return d; };
  const chips = list => {
    const d = el("div", "wkr-sheet-parts");
    list.forEach(x => {
      const c = el("span", "wkr-" + x.type), g = el("i", "", x.chars || "");
      g.lang = "ja";
      if (!x.chars && x.img) { const im = el("img"); im.src = x.img; im.alt = ""; g.append(im); }
      c.append(g, el("small", "", x.meanings[0]));
      d.append(c);
    });
    return d;
  };
  const note = txt => el("p", "wkr-mine", txt);
  const noStory = () => note(S.demo ? "La démo n'en a pas : avec ta clé, ce sont ceux de WaniKani qui s'affichent ici."
    : "WaniKani n'en donne pas pour cet item.");

  const hd = el("div", "wkr-sheet-hd"), ch = el("div", "wkr-sheet-c wkr-" + it.type + ((it.chars || "").length > 2 ? " wkr-long" : ""), it.chars || ""), tt = el("div"), h = el("b", "", M ? it.meanings[0] : read(it));
  ch.lang = "ja";
  if (!it.chars && it.img) { const im = el("img"); im.src = it.img; im.alt = "radical"; ch.append(im); }
  h.id = "wkrSheetT";
  tt.append(h, el("span", "", KIND[it.type] + " · niveau " + it.level + (STG[it.stage] ? " · " + STG[it.stage] : "")));
  hd.append(ch, tt);
  const out = [];
  const typed = t.wrong.filter(w => w.v);
  if (typed.length) {
    const p = el("p", "wkr-sheet-you", "Tu as répondu ");
    typed.forEach((w, n) => { if (n) p.append(", "); p.append(el("s", "", w.v), " (" + (w.k === "m" ? "sens" : "lecture") + ")"); });
    out.push(p);
  }

  const colM = [], colR = [];
  if (M) {
    const p = el("p");
    p.append(el("b", "", it.meanings[0]));
    const more = it.meanings.slice(1).concat(it.extra.filter(x => !it.syn.includes(x)));
    if (more.length) p.append(", " + more.join(", "));
    if (it.syn.length) p.append(el("span", "wkr-mine", " · tes synonymes : " + it.syn.join(", ")));
    colM.push(sec("Sens", p));
    if (it.pos.length) colM.push(sec("Nature", el("p", "", it.pos.join(", "))));
    const parts = it.parts.map(id => S.pool.get(id)).filter(Boolean);
    if (parts.length) colM.push(sec(it.type === "kanji" ? "Radicaux" : "Kanji", chips(parts)));
    colM.push(sec("Moyen mnémotechnique · sens", it.mm ? rich(it.mm) : noStory(), it.mh && rich(it.mh, "wkr-hint")));
    if (it.mn) colM.push(sec("Ta note · sens", note(it.mn)));
  }
  if (R) {
    if (it.type === "kanji") {
      const d = el("div", "wkr-sheet-rd");
      for (const [ty, name] of [["onyomi", "on'yomi"], ["kunyomi", "kun'yomi"], ["nanori", "nanori"]]) {
        const rs = it.readings.filter(r => r.t === ty), x = el("div", rs.some(r => r.ok) ? "" : "wkr-off"), b = el("b", "", rs.map(r => r.r).join("、") || "–");
        b.lang = "ja";
        x.append(el("small", "", name), b);
        d.append(x);
      }
      colR.push(sec("Lectures", d));
    } else {
      const b = el("p", "wkr-sheet-big", read(it)), s = soundBtn(it);
      if (s) b.append(s);
      b.lang = "ja";
      colR.push(sec("Lecture", b));
    }
    colR.push(sec("Moyen mnémotechnique · lecture", it.rm ? rich(it.rm) : noStory(), it.rh && rich(it.rh, "wkr-hint")));
    if (it.rn) colR.push(sec("Ta note · lecture", note(it.rn)));
  }
  if (M && it.ctx.length) {
    out.push(sec("Exemples", ...it.ctx.slice(0, 3).map(c => {
      const d = el("div", "wkr-sheet-ex"), j = el("p", "", c.ja);
      j.lang = "ja";
      d.append(j, el("small", "", c.en));
      return d;
    })));
  }
  const words = M && it.type === "kanji" ? it.am.map(id => S.pool.get(id)).filter(Boolean).slice(0, 12) : [];
  if (words.length) out.push(sec("Mots qui l'utilisent", chips(words)));
  if (!M) colM.push(el("p", "wkr-lock", "🔒 Le sens et son moyen mnémotechnique : visibles une fois la carte sens passée."));
  if (hasR && !R) colR.push(el("p", "wkr-lock", "🔒 Les lectures et leur moyen mnémotechnique : visibles une fois la carte lecture passée."));
  // Sur ordinateur : le sens à gauche, la lecture à droite, le reste dessous.
  const body = el("div", "wkr-sheet-body"), cols = el("div", "wkr-sheet-cols"), cm = el("div"), cr = el("div");
  cm.append(...colM);
  cr.append(...colR);
  cols.append(cm, cr);
  const extra = out.splice(typed.length ? 1 : 0);
  body.append(...out, cols, ...extra);
  return { hd, body };
}

function initSwipe() {
  $("wkrSwNo").onclick = () => swGrade(false);
  $("wkrSwYes").onclick = () => swGrade(true);
  $("wkrSwUndo").onclick = swUndo;
  $("wkrSheetBg").onclick = closeSheet;
  // Fiche : la tirer vers le bas la ferme.
  let y = null;
  $("wkrSheet").addEventListener("pointerdown", e => { y = $("wkrSheet").scrollTop <= 0 && e.target.closest(".wkr-sheet-grab, .wkr-sheet-hd") ? e.clientY : null; });
  $("wkrSheet").addEventListener("pointerup", e => { if (y != null && e.clientY - y > 60) closeSheet(); y = null; });
  document.addEventListener("keydown", e => {
    if (!visible("wkrSw") || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key;
    if (S.sheet) { if (k === "Escape" || k === "ArrowDown") { e.preventDefault(); closeSheet(); } return; }
    if ((k === "Enter" || k === " ") && e.target.closest && e.target.closest("button, a, input, summary")) return;   // le bouton s'en charge
    const act = { " ": swFlip, Enter: swFlip, ArrowRight: () => swGrade(true), ArrowLeft: () => swGrade(false),
      ArrowUp: () => (S.q && S.q.shown ? openSheet() : swFlip()), Escape: swUndo, Backspace: swUndo }[k];
    if (act) { e.preventDefault(); act(); }
  });
}

// ---------- Leçons : la fiche de chaque item, puis le quiz ----------
// `S.lzAll` : les leçons pas encore présentées (ordre de WaniKani) ; `S.lz` : le lot en cours { items, i, max }.

const YOMI = { onyomi: "on'yomi", kunyomi: "kun'yomi", nanori: "nanori" };
const SWIPE_LZ = 70;

function lzBegin(list) {
  if (list) S.lzAll = list.slice();
  clearInterval(pauseTimer);
  closeSheet();
  S.lesson = true;
  S.on = true;
  const items = S.lzAll.splice(0, +$("wkrLsize").value);
  S.lz = { items, i: 0, max: 0 };
  renderSound();
  show("wkrLz");
  lzRender(0);
  $("wkrLzCard").focus({ preventScroll: true });
  // Radicaux d'un kanji, mots qui l'utilisent : chargés ensuite, la fiche se complète.
  need(items.flatMap(i => i.parts.concat(i.am.slice(0, 12)))).then(() => { if (S.lz && S.lz.items === items) lzRender(0, true); }).catch(() => {});
}

const glyph = (box, it) => {
  box.lang = "ja";
  if (it.chars) box.textContent = it.chars;
  else if (it.img) { const im = el("img"); im.src = it.img; im.alt = it.meanings[0]; box.append(im); }
  else box.textContent = it.meanings[0];
  return box;
};

// `quiet` : la même fiche, complétée (pas de son à nouveau).
function lzRender(dir = 0, quiet) {
  const { items, i } = S.lz, it = items[i], n = (it.chars || "").length;
  S.lz.max = Math.max(S.lz.max, i);
  $("wkrLzN").textContent = "Leçon " + (i + 1) + " / " + items.length;
  $("wkrLzDots").replaceChildren(...items.map((x, j) => {
    const b = glyph(el("button", "wkr-" + x.type + ((x.chars || "").length > 1 ? " wkr-long" : "") + (j <= S.lz.max ? " wkr-seen" : "")), x);
    b.type = "button";
    b.setAttribute("aria-label", "Leçon " + (j + 1) + " : " + (x.chars || x.meanings[0]));
    if (j === i) b.setAttribute("aria-current", "true");
    b.onclick = () => lzGo(j - S.lz.i);
    return b;
  }));
  const c = $("wkrLzCard"), hero = el("div", "wkr-lz-hero");
  const ch = glyph(el("div", "wkr-lz-c" + (n > 5 ? " wkr-xlong" : n > 2 ? " wkr-long" : "")), it);
  const r = qs(it).includes("r") && it.readings.find(x => x.ok);
  hero.append(el("span", "wkr-kind", KIND[it.type]), el("span", "wkr-lz-lv", "Niveau " + it.level + " · nouveau"), ch, el("b", "wkr-lz-m", it.meanings[0]));
  if (r) {
    const x = el("span", "wkr-lz-r", r.r + (it.type === "kanji" && YOMI[r.t] ? " · " + YOMI[r.t] : "")), s = soundBtn(it, "wkr-snd-sm");
    x.lang = "ja";
    if (s) { x.append(s); if (!quiet) autoSay(it, s); }
    hero.append(x);
  }
  // Toute la fiche, comme après les deux questions passées.
  const { body } = sheetParts({ it, good: {}, miss: { m: 0, r: 0 }, wrong: [], f: {} }, null, true);
  body.classList.add("wkr-lz-body");
  c.className = "wkr-lz-card wkr-" + it.type;
  if (dir) { void c.offsetWidth; c.style.setProperty("--wkr-lz-from", (dir < 0 ? -24 : 24) + "px"); c.classList.add("wkr-lz-in"); }
  c.dataset.chars = it.chars || it.meanings[0];
  c.replaceChildren(hero, body);
  $("wkrLzPrev").disabled = !i;
  $("wkrLzNext").textContent = i === items.length - 1 ? "Au quiz →" : "Suivant →";
  $("wkrLzHelp").textContent = matchMedia("(hover: none)").matches ? "Glisse à gauche pour la suivante, à droite pour revenir"
    : "← → pour passer d'un item à l'autre";
}

function lzGo(d) {
  if (!S.lz || !d) return;
  const j = S.lz.i + d;
  if (j < 0) return;
  if (j >= S.lz.items.length) return lzReady();
  S.lz.i = j;
  lzRender(d);
  scrollTo(0, 0);
}

function lzReady() {
  const items = S.lz.items, n = items.length, how = $("wkrHow").value === "swipe" ? "en glissant" : "au clavier";
  $("wkrReadySub").textContent = (n > 1 ? "Les " + n + " items que tu viens de voir, " : "L'item que tu viens de voir, ") + how + ". "
    + "Une erreur fait revenir la carte, sans rien compter.";
  $("wkrReadyRow").replaceChildren(...items.map(x => glyph(el("span", "wkr-" + x.type + ((x.chars || "").length > 1 ? " wkr-long" : "")), x)));
  $("wkrReadyNote").textContent = S.demo ? "Démo : rien n'est envoyé à WaniKani."
    : "Chaque item réussi commence sur WaniKani (Apprentice 1) : ça ne s'annule pas.";
  // Mots en kanji de la leçon : on propose de les écrire d'abord.
  const words = lzWords();
  setHidden("wkrWriteOffer", !words.length);
  $("wkrWriteStart").textContent = words.length > 1 ? "✍️ Écrire les " + words.length + " mots" : "✍️ Écrire le mot";
  $("wkrWriteList").replaceChildren(...words.map(w => {
    const fresh = newKanjiOf(w), d = el("div"), b = el("b", "", w.chars);
    b.lang = "ja";
    d.append(b, el("small", "", fresh.length ? fresh.join(" ") + (fresh.length > 1 ? " : nouveaux" : " : nouveau") + " à l'écriture" : "kanji déjà connus"));
    return d;
  }));
  $("wkrQuizGo").className = words.length ? "link" : "primary wkr-go";
  $("wkrQuizGo").textContent = words.length ? "Aller directement au quiz" : "Commencer le quiz";
  show("wkrReady");
  $("wkrReadyT").focus({ preventScroll: true });
}

const lzWords = () => S.lz.items.filter(i => i.type === "vocabulary" && needsKanji(i))
  .map(i => ({ chars: i.chars, meaning: i.meanings[0], reading: read(i) }));

function lzQuiz() {
  S.queue = shuffle(S.lz.items.slice());
  newRound();
}

function initLessons() {
  $("wkrLzPrev").onclick = () => lzGo(-1);
  $("wkrLzNext").onclick = () => lzGo(1);
  $("wkrLzQuit").onclick = home;
  $("wkrQuizGo").onclick = lzQuiz;
  $("wkrWriteStart").onclick = () => { show("wkrWrite"); startWriting(lzWords(), lzQuiz); };
  $("wkrLzAgain").onclick = () => { S.lz.i = 0; show("wkrLz"); lzRender(-1); $("wkrLzCard").focus({ preventScroll: true }); };
  // Glisser la fiche : à gauche la suivante, à droite la précédente (le défilement vertical reste au navigateur).
  const c = $("wkrLzCard");
  let p = null;
  const reset = () => { c.style.transition = ""; c.style.transform = ""; };
  c.addEventListener("pointerdown", e => { if (e.button > 0) return; p = { x: e.clientX, y: e.clientY, id: e.pointerId }; });
  c.addEventListener("pointermove", e => {
    if (!p || e.pointerId !== p.id) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 8) { c.style.transition = "none"; c.style.transform = "translateX(" + dx / 3 + "px)"; }
  });
  c.addEventListener("pointerup", e => {
    if (!p || e.pointerId !== p.id) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p = null;
    reset();
    if (Math.abs(dx) >= SWIPE_LZ && Math.abs(dx) > 1.5 * Math.abs(dy)) lzGo(dx < 0 ? 1 : -1);
  });
  c.addEventListener("pointercancel", () => { p = null; reset(); });
  document.addEventListener("keydown", e => {
    if (!visible("wkrLz") || S.sheet || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (d) { e.preventDefault(); lzGo(d); }
  });
}

// ---------- Son : la prononciation des mots ----------

let soundOn = load(KEY_SOUND, true) !== false, voiceTurn = 0, nowPlaying = null;

// Joue la prononciation d'un mot ; `btn` (🔊) s'allume le temps du son. Une voix par mot, en alternance ;
// réécouter garde la même voix.
function say(it, btn) {
  if (!it.au || !it.au.length) return;
  hush();
  if (it.vi == null) it.vi = voiceTurn++ % it.au.length;
  const a = new Audio(it.au[it.vi].url), done = () => { if (btn) btn.classList.remove("wkr-snd-on"); if (nowPlaying && nowPlaying.a === a) nowPlaying = null; };
  nowPlaying = { a, done };
  if (btn) btn.classList.add("wkr-snd-on");
  a.onended = a.onerror = done;
  const p = a.play();
  if (p && p.catch) p.catch(done);   // pas de réseau, ou le navigateur refuse : la séance continue sans son
}
const autoSay = (it, btn) => { if (soundOn && !S.demo) say(it, btn); };
function hush() {
  if (!nowPlaying) return;
  try { nowPlaying.a.pause(); } catch (e) {}
  nowPlaying.done();
}
// Bouton 🔊 d'un mot (rien si le mot n'a pas d'audio).
function soundBtn(it, cls = "") {
  if (!it.au || !it.au.length) return null;
  const b = el("button", "wkr-snd " + cls, "🔊");
  b.type = "button";
  b.setAttribute("aria-label", "Écouter la prononciation de " + (it.chars || read(it)));
  b.onclick = e => { e.stopPropagation(); say(it, b); };
  return b;
}
// Au clavier : « Écouter 🔊 » sous la lecture jugée, et le son part.
function listen(note, it, after) {
  const b = soundBtn(it, "wkr-snd-sm");
  if (!b) return;
  const w = el("span", "wkr-listen", "Écouter");
  w.append(b);
  if (after) note.append(w); else note.prepend(w);
  autoSay(it, b);
}
// « Son » / « Muet », en séance (les trois écrans).
function renderSound() {
  document.querySelectorAll("#wkr .wkr-mute").forEach(b => {
    b.setAttribute("aria-pressed", String(!soundOn));
    b.replaceChildren(el("span", "", soundOn ? "🔊" : "🔇"), el("b", "", soundOn ? "Son" : "Muet"));
    b.setAttribute("aria-label", soundOn ? "Son activé : couper" : "Son coupé : remettre");
    b.hidden = S.demo;   // la démo n'a pas de son
  });
}
function toggleSound() {
  soundOn = !soundOn;
  save(KEY_SOUND, soundOn);
  if (!soundOn) hush();
  renderSound();
}

// ---------- Récap : à quoi ressemble ce que tu as raté ----------

const same = (a, b) => a === b || (b.length > 5 && lev(a, b) <= 1);
const hit = (c, w) => !w.v ? false : w.k === "m" ? c.meanings.concat(c.extra).some(m => same(norm(w.v), norm(m))) : c.readings.some(r => hira(r.r) === w.v);
// Subjects pas encore chargés (composants, kanji proches…), gardés dans S.pool.
async function need(ids) {
  ids = [...new Set(ids)].filter(i => !S.pool.has(i));
  if (ids.length && !S.demo) (await byIds("subjects", "ids", ids)).forEach(x => S.pool.set(x.id, conv(x)));
}
// Va chercher les kanji qui partagent des radicaux, et les mots qui partagent un kanji.
async function widen(its) {
  if (S.demo) return;
  const parts = i => i.parts.map(p => S.pool.get(p)).filter(Boolean);
  await need(its.flatMap(i => i.parts.concat(i.sim)));
  await need(its.flatMap(i => parts(i).flatMap(p => p.am.concat(p.sim))));
}
// Items proches d'une carte ratée ; `h` : la réponse donnée est celle de cet item (confusion probable).
function kin(t) {
  const a = t.it, skel = x => (x.chars || "").replace(/[ぁ-んァ-ヶー〜]/g, "");
  const psim = a.type === "vocabulary" ? a.parts.flatMap(p => (S.pool.get(p) || { sim: [] }).sim) : [];
  return [...S.pool.values()].filter(c => c.id !== a.id && c.level <= S.level && c.chars && c.chars !== a.chars).map(c => {
    const sh = c.parts.filter(p => a.parts.includes(p)).length, sim = a.sim.includes(c.id) || psim.includes(c.id), twin = c.type === a.type;
    const h = t.wrong.find(w => hit(c, w) && (w.k === "m" || sh || sim));
    const like = sim || (twin && a.type === "kanji" && sh >= 2) || (twin && a.type === "vocabulary" && sh && skel(c) === skel(a));
    return { c, h, s: (h ? 100 : 0) + (sim ? 10 : 0) + (twin ? 3 : 0) + (like ? 5 : 0) + sh, on: h || like };
  }).filter(x => x.on).sort((x, y) => y.s - x.s).slice(0, 4);
}
// Kanji pris pour un kanji proche (la réponse tapée est la sienne) : retenu pour l'écran « Kanji similaires » (js/similar.js).
function countKanjiConfusions(tiles) {
  tiles.filter(t => t.it.type === "kanji").forEach(t => kin(t).forEach(({ c, h }) => {
    if (h && c.type === "kanji" && (t.it.sim.includes(c.id) || c.parts.some(p => t.it.parts.includes(p)))) countConfusion(t.it.chars, c.chars);
  }));
}
const read = i => i.readings.filter(x => x.ok).map(x => x.r).join("、");
function recap(bad, ready) {
  $("wkrRecap").replaceChildren(...(bad.length ? [el("h3", "", "Tes erreurs")] : []), ...bad.map(t => {
    const a = t.it, b = el("article", "wkr-err"), row = el("div", "wkr-kin"), ks = ready ? kin(t) : [];
    const card = (i, c) => {
      const d = el("div", c), g = el("div", "wkr-g", i.chars || "");
      g.lang = "ja";
      if (!i.chars && i.img) { const m = el("img"); m.src = i.img; m.alt = "radical"; g.append(m); }
      const r = el("small", "", read(i));
      r.lang = "ja";
      d.append(g, r, el("small", "", i.meanings.slice(0, 2).join(", ")));
      return d;
    };
    row.append(card(a, "wkr-first"), ...ks.map(k => card(k.c, k.h ? "wkr-hit" : "")));
    b.append(row);
    const typed = t.wrong.filter(w => w.v);
    if (typed.length) {
      const p = el("p", "", "Tu as répondu ");
      typed.forEach((w, n) => { if (n) p.append(", "); p.append(el("s", "", w.v)); });
      b.append(p);
    } else b.append(el("p", "", "Raté : " + [...new Set(t.wrong.map(w => w.k === "m" ? "le sens" : "la lecture"))].join(" et ")));
    const h = ks.find(k => k.h);
    if (h) b.append(el("p", "", "Confusion probable avec " + h.c.chars + (read(h.c) ? " (" + read(h.c) + ")" : "") + " : c'est lui, « " + h.h.v + " »."));
    const mn = [a.mm && t.miss.m && a.mm, a.rm && t.miss.r && a.rm].filter(Boolean);
    if (mn.length) { const d = el("details"); d.append(el("summary", "", "Moyen mnémotechnique"), ...mn.map(x => el("p", "", x.replace(/<[^>]+>/g, "")))); b.append(d); }
    return b;
  }));
}

// ---------- Envoi : une review reste en attente tant que WaniKani n'a pas répondu ----------

const savePending = () => save(KEY_PENDING, pending);
const saveRefused = () => save(KEY_REFUSED, refused);
const review = p => ({ review: { assignment_id: p.assignment_id, incorrect_meaning_answers: p.incorrect_meaning_answers, incorrect_reading_answers: p.incorrect_reading_answers } });
const when = at => new Date(at).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });

// État réel de l'item sur WaniKani : plus disponible (available_at nul ou futur) = sa review est déjà faite.
async function assignmentState(id) {
  const a = (await api("assignments/" + id)).data;
  const at = a.available_at;
  return { done: !at || new Date(at) > new Date(), at, stage: a.srs_stage };
}

// Envoie une review (ou commence une leçon). Renvoie la réponse de WaniKani, ou { already } si c'était déjà fait.
// Lève une erreur : `refused` = WaniKani a dit non (on passe à la suite), sinon on réessaiera plus tard.
async function register(p) {
  if (p.start) return registerStart(p);
  if (p.unsure) {   // un envoi précédent est resté sans réponse : il a peut-être abouti
    const st = await assignmentState(p.assignment_id);
    if (st.done) return { already: st.at };
  }
  p.unsure = true;   // noté avant l'envoi : si la page se ferme pendant la requête, on revérifiera
  savePending();
  let e;
  try { return await api("reviews", { method: "POST", body: JSON.stringify(review(p)) }); } catch (x) { e = x; }
  if (!e.unsure) { p.unsure = false; savePending(); }   // WaniKani a répondu : rien n'a été enregistré
  if (e.status === 422 && !e.ours) {
    const st = await assignmentState(p.assignment_id);
    if (st.done) return { already: st.at };
    e.why = "« " + (e.why || "aucun motif donné") + " » (étape " + (STG[st.stage] || st.stage) + ", disponible depuis " + when(st.at) + ")";
    e.refused = true;
  }
  if (e.status === 404 && !e.ours) { e.why = "« " + (e.why || "introuvable") + " »"; e.refused = true; }
  if (e.status === 400 && e.ours) { e.why = "refusé par le serveur Kanji Keiko : " + e.why; e.refused = true; }   // ne bloque pas la file
  throw e;
}

// Leçon faite : l'item commence sur WaniKani. Déjà commencé (started_at) = rien à refaire.
async function registerStart(p) {
  const started = async () => {
    const a = (await api("assignments/" + p.assignment_id)).data;
    return { started: !!a.started_at, at: a.available_at, stage: a.srs_stage };
  };
  if (p.unsure) { const st = await started(); if (st.started) return { already: st.at }; }
  p.unsure = true;
  savePending();
  let e;
  try { return await api("assignments/" + p.assignment_id + "/start", { method: "PUT", body: "{}" }); } catch (x) { e = x; }
  if (!e.unsure) { p.unsure = false; savePending(); }
  if (e.status === 422 && !e.ours) {
    const st = await started();
    if (st.started) return { already: st.at };
    e.why = "« " + (e.why || "aucun motif donné") + " » (leçon pas commencée)";
    e.refused = true;
  }
  if (e.status === 404 && !e.ours) { e.why = "« " + (e.why || "introuvable") + " »"; e.refused = true; }
  if (e.status === 400 && e.ours) { e.why = "refusé par le serveur Kanji Keiko : " + e.why; e.refused = true; }
  if (e.status === 403 && !e.ours) e.message = NO_PERM.start;
  throw e;
}

async function flush() {
  if (sending || !pending.length) return;
  sending = true;
  sendErr = "";
  clearTimeout(retryTimer);
  renderSendState();
  let retry = false;
  while (pending.length) {
    const p = pending[0], t = S.log.find(t => t.it.aid === p.assignment_id);
    try {
      const j = await register(p);
      if ("already" in j) S.old.push(p.label + (p.start ? " (leçon déjà faite)" : j.already ? " (prochaine review : " + when(j.already) + ")" : ""));
      else {
        S.sent++;
        const a = j && (j.resources_updated ? j.resources_updated.assignment : j.object === "assignment" ? j : null);
        if (t && a) lastMsg(p.label + " : " + (STG[t.it.stage] || "") + " → " + (STG[a.data.srs_stage] || ""));
      }
    } catch (e) {
      if (!e.refused) { sendErr = e.message; retry = e.retry; break; }
      refused.push({ label: p.label, why: e.why, at: Date.now() });
      saveRefused();
    }
    pending.shift();
    savePending();
    renderSendState();
  }
  sending = false;
  if (retry && pending.length) retryTimer = setTimeout(flush, SEND_RETRY_MS);
  renderSendState();
}

const plural = (n, word) => n + " " + word + (n > 1 ? "s" : "");

// Compteurs d'envoi, partout où ils sont affichés : en séance, en fin de séance, sur l'écran de départ.
function renderSendState() {
  const live = !S.demo, blocked = pending.length && sendErr && !sending;
  const counts = "Enregistrés : " + S.sent + (S.old.length ? " · déjà faits : " + S.old.length : "")
    + " · en attente : " + pending.length + " · refusés : " + refused.length;

  const m = $("wkrMode");
  m.classList.toggle("wkr-ko", !!(live && (blocked || refused.length)));
  m.textContent = S.demo ? "Démo : rien n'est envoyé" : counts + (blocked ? " — envoi bloqué" : sending ? " — envoi…" : "");

  const out = [];
  if (live && S.lesson) out.push(plural(S.sent, "leçon") + " commencée" + (S.sent > 1 ? "s" : "") + " sur WaniKani (Apprentice 1).");
  else if (live) out.push(plural(S.sent, "résultat") + " enregistré" + (S.sent > 1 ? "s" : "") + " sur WaniKani.");
  else out.push("Démo : rien n'a été envoyé à WaniKani.");
  if (live && S.old.length) out.push("Déjà faits sur WaniKani, donc rien à envoyer : " + S.old.join(", ") + ".");
  if (pending.length) out.push(plural(pending.length, "résultat") + " en attente, gardé" + (pending.length > 1 ? "s" : "") + " dans ce navigateur." + (blocked ? " " + sendErr : ""));
  const d = $("wkrDPend");
  d.textContent = out.join(" ");
  d.classList.toggle("wkr-bad", !!(blocked || (live && refused.length)));
  setHidden("wkrRetry", !blocked);

  // Pendant la séance : pourquoi l'envoi est bloqué, et le dernier refus, en clair au-dessus des cartes.
  const last = refused[refused.length - 1];
  const playErr = live && blocked ? "Envoi bloqué (" + plural(pending.length, "résultat") + " en attente, rien n'est perdu) : " + sendErr
    : live && last && last.at >= S.startedAt ? "Refusé par WaniKani : " + last.label + " : " + last.why : "";
  for (const id of ["wkrPlayErr", "wkrSwErr"]) { $(id).textContent = playErr; setHidden(id, !playErr); }
  $("wkrSwMode").dataset.counts = m.textContent;
  $("wkrSwMode").classList.toggle("wkr-ko", m.classList.contains("wkr-ko"));
  renderSwMode();

  // Écran de départ : ce qui attend encore d'une séance précédente, et ce que WaniKani a refusé.
  const q = $("wkrQueue");
  q.textContent = pending.length || refused.length || S.sent
    ? counts + (blocked ? ". Envoi bloqué : " + sendErr : sending ? ". Envoi en cours…" : pending.length ? "." : "")
    : "";
  q.classList.toggle("wkr-bad", !!(blocked || refused.length));
  setHidden("wkrSendNow", !blocked);
  renderRefused();
  renderEntry();
}

function renderRefused() {
  for (const id of ["wkrRefused", "wkrDRefused"]) {
    const box = $(id);
    setHidden(id, !refused.length);
    if (!refused.length) { box.replaceChildren(); continue; }
    const ul = el("ul");
    refused.forEach(r => ul.append(el("li", "", r.label + " : " + r.why)));
    const clear = el("button", "link", "Effacer la liste");
    clear.type = "button";
    clear.onclick = () => { refused = []; saveRefused(); renderSendState(); };
    box.replaceChildren(el("p", "", "Refusés par WaniKani (rien n'a été enregistré pour eux) :"), ul, clear);
  }
}

// ---------- Avant la séance : la clé a-t-elle la permission (reviews:create, assignments:start) ? ----------

const TOKENS = "Sur wanikani.com → Settings → API Tokens, crée une clé en cochant reviews:create et assignments:start, puis remplace l'ancienne dans Réglages → WaniKani.";
const NO_PERM = {
  send: "Ta clé WaniKani peut lire tes reviews mais pas les enregistrer : il lui manque la permission reviews:create. " + TOKENS,
  start: "Ta clé WaniKani ne peut pas commencer de leçons : il lui manque la permission assignments:start. " + TOKENS,
};
const wantPerm = () => $("wkrWhat").value === "les" ? "start" : "send";

// Demande au serveur (voir canDo dans src/wanikani.js). Renvoie "" si c'est permis, sinon le message,
// affiché sur l'écran de départ (rien si tout va bien). `what` : "send" (reviews) ou "start" (leçons).
async function checkSend(what = wantPerm()) {
  let why = "";
  try {
    const j = await api("api/wk/can-" + what);
    why = j.ok ? "" : j.wk === 403 ? NO_PERM[what] : j.wk === 401 ? WK_MSG[401]
      : "Impossible de vérifier ta clé : WaniKani a répondu " + j.wk + (j.error ? " (« " + j.error + " »)" : "") + ".";
  } catch (e) {
    why = e.message;
  }
  if (what === wantPerm()) $("wkrSendCheck").textContent = why;
  return why;
}

// ---------- Fin de séance ----------

function end() {
  if (!inPlay()) return;
  swCommit();
  closeSheet();
  S.rounds++;
  const miss = S.log.filter(missed), n = S.log.length, left = S.lesson ? S.lzAll.length : S.queue.length;
  $("wkrDTitle").textContent = S.lesson ? plural(n, "leçon") + " apprise" + (n > 1 ? "s" : "") + " · " + (n - miss.length) + " du premier coup"
    : (n - miss.length) + " sur " + n + " du premier coup";
  $("wkrRingN").textContent = (n - miss.length) + "/" + n;
  $("wkrRing").style.setProperty("--wkr-p", n ? 100 * (n - miss.length) / n : 0);
  $("wkrDText").textContent = S.lesson
    ? (S.demo ? "" : "Elles reviendront en review dans quelques heures (Apprentice 1). ") + (left ? "Il reste " + plural(left, "leçon") + "." : "Plus de leçons pour l'instant.")
    : (left ? "Il reste " + plural(left, "item") + ". À ce rythme, tu auras tout fini dans " + dur(left * S.ms / n) + ". " : "Plus rien à revoir pour l'instant. ")
    + (left && S.rounds % 2 === 0 ? "Deux sessions d'affilée : lève-toi deux minutes avant la suite." : "");
  fillStats("wkrDStats", [["Réussite", rate()], ["Sans faute", clean()], ["Temps", mmss(S.ms)], ["Items / min", perMin()], ["Erreurs", String(miss.reduce((a, t) => a + t.wrong.length, 0))]]);
  if (n && S.ms > 10000 && !S.lesson) {   // rythme, pour estimer la durée d'une séance sur l'écran de départ
    const o = load(KEY_OPT, {}) || {}, v = S.ms / n;
    save(KEY_OPT, Object.assign(o, { msPer: o.msPer ? (o.msPer + v) / 2 : v }));
  }
  recap(miss, S.demo);
  if (miss.length && !S.demo) {
    const log = S.log, w = el("p", "note", "Recherche des kanji proches…");
    $("wkrRecap").append(w);
    widen(miss.map(t => t.it)).then(() => { if (log !== S.log) return; recap(miss, true); countKanjiConfusions(miss); }).catch(() => { w.textContent = "Les kanji proches n'ont pas pu être chargés."; });
  }
  $("wkrNext").textContent = S.lesson ? "Leçons suivantes" : "Continuer";
  setHidden("wkrNext", !left);
  setHidden("wkrPause", !left);
  setHidden("wkrClock", true);
  renderSendState();
  show("wkrDone");
  (left ? $("wkrNext") : $("wkrHome2")).focus();
}

function pause() {
  clearInterval(pauseTimer);
  const stop = Date.now() + 120000, c = $("wkrClock");
  setHidden("wkrClock", false);
  const tick = () => {
    const s = Math.max(0, Math.ceil((stop - Date.now()) / 1000));
    c.textContent = s ? (s / 60 | 0) + ":" + String(s % 60).padStart(2, "0") : "C'est reparti";
    if (!s) clearInterval(pauseTimer);
  };
  tick();
  pauseTimer = setInterval(tick, 500);
}

// Retour à l'écran de départ (la séance est abandonnée ; ce qui a été envoyé l'est).
function home() {
  swCommit();   // en glissant, le dernier item fini part (il n'attendait plus qu'un éventuel ↶)
  closeSheet();
  clearInterval(pauseTimer);
  clearInterval(clockTimer);
  clearTimeout(S.endTimer);
  hush();
  S.on = false;
  S.lesson = false;
  S.lz = null;
  S.lzAll = [];
  S.queue = [];
  S.log = [];
  S.tiles = [];
  $("wkrGrid").replaceChildren();
  $("wkrSwStack").replaceChildren();
  startView();
  show("wkrHome");
  renderSendState();
  if (wkrStatus.enabled) countReviews();   // nombre à jour sur l'écran de départ
}

// ---------- Démarrage ----------

const err = m => { $("wkrErr").textContent = m; setHidden("wkrErr", !m); };

// ---------- Écran de départ : un choix par écran, puis un résumé ----------

const OPT = [["wkrWhat", "what"], ["wkrHow", "how"], ["wkrSize", "size"], ["wkrOrder", "order"], ["wkrGoal", "goal"], ["wkrGap", "gap"], ["wkrLsize", "lsize"]];
const lessons = () => $("wkrWhat").value === "les";
const wizard = () => lessons() ? ["what", "how", "lsize"] : ["what", "how", "goal", "order"];
const STEP_NAME = { what: "Quoi", how: "Mode", goal: "Combien", lsize: "Combien", order: "Ordre" };
const SEL = { what: "wkrWhat", how: "wkrHow", goal: "wkrGoal", order: "wkrOrder", gap: "wkrGap", size: "wkrSize", lsize: "wkrLsize" };
let flow = { kind: "sum", step: "sum" };   // kind : "wiz" (les étapes à la suite), "one" (un réglage depuis le résumé), "sum"

function saveOptions() {
  const o = load(KEY_OPT, {}) || {};
  OPT.forEach(([id, k]) => { o[k] = $(id).value; });
  save(KEY_OPT, o);
}
// Rien d'enregistré : mode selon l'appareil (écran tactile sans souris → en glissant). Renvoie vrai si des réglages existaient.
function loadOptions() {
  const o = load(KEY_OPT, null) || {};
  $("wkrHow").value = matchMedia("(hover: none)").matches ? "swipe" : "grid";
  for (const [id, k] of OPT) {
    if (o[k] && [...$(id).options].some(x => x.value === String(o[k]))) $(id).value = o[k];
  }
  return !!o.how;
}
const label = (id, v = $(id).value) => {
  const b = document.querySelector('[data-for="' + id + '"] [data-v="' + v + '"] b');
  return b ? b.textContent : "";
};
function syncPicks() {
  document.querySelectorAll("#wkrStart [data-for]").forEach(g => {
    const v = $(g.dataset.for).value;
    g.querySelectorAll("[data-v]").forEach(b => b.setAttribute("aria-pressed", b.dataset.v === v));
  });
  $("wkrSumWhat").textContent = (lessons() ? "🌱 " : "🔁 ") + label("wkrWhat");
  $("wkrSumHow").textContent = ($("wkrHow").value === "swipe" ? "👆 " : "⌨️ ") + label("wkrHow");
  $("wkrSumLsize").textContent = label("wkrLsize");
  setHidden("wkrSumGoalRow", lessons());
  setHidden("wkrSumOrderRow", lessons());
  setHidden("wkrSumLsizeRow", !lessons());
  $("wkrSumGoal").textContent = label("wkrGoal");
  $("wkrSumOrder").textContent = label("wkrOrder");
  $("wkrSumGap").textContent = label("wkrGap");
  $("wkrSumSize").textContent = label("wkrSize");
  setHidden("wkrSumSizeRow", $("wkrHow").value !== "grid");
  renderGoals();
}
// Durée estimée de chaque choix, d'après le rythme des séances précédentes.
function renderGoals() {
  const per = (load(KEY_OPT, {}) || {}).msPer, n = wkrStatus.available;
  const est = k => per ? "≈ " + Math.max(1, Math.round(k * per / 60000)) + " min" : "";
  $("wkrT10").textContent = est(10);
  $("wkrT20").textContent = est(20);
  $("wkrT40").textContent = est(40);
  $("wkrTAll").textContent = n ? (n > 1 ? "les " + n : "la seule") + (per ? " · " + est(n) : "") : "";
  const l = wkrStatus.lessons;
  $("wkrWhatRev").textContent = n == null ? "" : String(n);
  $("wkrWhatLes").textContent = l == null ? "" : String(l);
  for (const k of [3, 5, 10]) $("wkrL" + k).textContent = l && l <= k ? (l > 1 ? "les " + l : "la seule") : "";
}
function step(name) {
  flow.step = name;
  document.querySelectorAll("#wkrStart .wkr-step").forEach(x => { x.hidden = x.dataset.step !== name; });
  const W = wizard(), i = W.indexOf(name), wiz = flow.kind === "wiz";
  setHidden("wkrSteps", !wiz);
  $("wkrSteps").replaceChildren(...W.map((_, n) => el("i", n <= i ? "wkr-on" : "")));
  const prev = wiz ? (i > 0 ? "← " + STEP_NAME[W[i - 1]] : "") : name !== "sum" ? "← Résumé" : "";
  $("wkrPrev").textContent = prev;
  setHidden("wkrNav", !prev);
  setHidden("wkrDemo", !(name === "what" || name === "how" || name === "sum"));
  $("wkrOrderSub").textContent = wiz ? "Puis la séance commence" : "Les items de la séance, dans cet ordre";
  $("wkrQSum").textContent = flow.again ? "On reprend comme la dernière fois ?" : "C'est parti";
  if (name !== "sum" || flow.focus) $(name === "sum" ? "wkrGo" : "wkrQ" + name[0].toUpperCase() + name.slice(1)).focus({ preventScroll: true });
  flow.focus = true;
}
// Vue de départ : le résumé s'il y a des réglages enregistrés, sinon les étapes.
function startView() {
  const again = !!(load(KEY_OPT, null) || {}).how;
  flow = { kind: again ? "sum" : "wiz", again, focus: false };
  syncPicks();
  step(again ? "sum" : "what");
}
function pick(name, v) {
  $(SEL[name]).value = v;
  saveOptions();
  syncPicks();
  if (name === "what" && wkrStatus.enabled) checkSend();   // la permission dépend de ce qu'on fait
  if (flow.kind !== "wiz") return step("sum");
  const W = wizard(), i = W.indexOf(name);
  if (i < W.length - 1) return step(W[i + 1]);
  flow = { kind: "sum", again: false, focus: true };   // dernière étape : la séance commence
  step("sum");
  $("wkrStart").requestSubmit();
}
function back() {
  if (flow.kind !== "wiz") return step("sum");
  const W = wizard(), i = W.indexOf(flow.step);
  if (i > 0) step(W[i - 1]);
}
// Bouton de départ : « Commencer · N » dès que le nombre de reviews est connu.
const goLabel = () => {
  if (lessons()) {
    const l = wkrStatus.lessons, k = l && Math.min(l, +$("wkrLsize").value);
    return l ? "Commencer · " + plural(k, "leçon") : "Charger mes leçons";
  }
  const n = wkrStatus.available;
  return n ? "Commencer · " + Math.min(n, +$("wkrGoal").value) : "Charger mes reviews";
};

function begin(q) {
  S.rounds = 0;
  S.lesson = false;
  S.queue = arrange(q, $("wkrOrder").value);
  newRound();
}

async function startReal(e) {
  e.preventDefault();
  err("");
  saveOptions();
  if (!wkrStatus.enabled) { await refreshWkReviews(); if (!wkrStatus.enabled) return err(wkrStatus.reason || "Les reviews WaniKani ne sont pas disponibles."); }
  S.demo = false;
  S.sent = 0; S.old = [];
  const b = $("wkrGo");
  b.disabled = true;
  b.textContent = "Chargement…";
  try {
    // La clé doit avoir le droit d'enregistrer, sinon pas de séance (les résultats ne pourraient pas partir).
    const why = await checkSend();
    if (why) throw new Error(why);
    let before = 0;
    if (pending.length) { await flush(); before = S.sent; }   // d'abord ce qui attend d'une séance précédente
    const sentMsg = before ? plural(before, "résultat") + " en attente envoyé" + (before > 1 ? "s" : "") : "";
    const q = await loadQueue(lessons() ? "lessons" : "review");
    if (q.length && lessons()) lzBegin(lessonOrder(q));
    else if (lessons()) err((sentMsg ? sentMsg + ". " : "") + "Aucune leçon disponible pour l'instant : WaniKani en débloque quand tu montes des items en Guru.");
    else if (q.length) { begin(q); if (sentMsg) lastMsg(sentMsg); }
    else err((before ? plural(before, "résultat") + " en attente envoyé" + (before > 1 ? "s" : "") + ". " : "") + "Aucune review disponible pour l'instant.");
  } catch (x) {
    err(x.message);
  }
  b.disabled = false;
  b.textContent = goLabel();
}

function startDemo() {
  err("");
  saveOptions();
  S.demo = true;
  S.level = 1;
  const d = demo();
  S.pool = new Map(d.map(i => [i.id, i]));
  if (lessons()) return lzBegin(lessonOrder(d.map(i => ({ ...i, stage: 0 }))));
  begin(d);
}

// Panneau de l'accueil : visible seulement si la fonctionnalité est disponible pour ce compte.
function renderEntry() {
  setHidden("wkrEntry", !wkrStatus.enabled);
  const n = wkrStatus.available, c = $("wkrHomeCount");
  if (!$("wkrGo").disabled || !wkrStatus.enabled) $("wkrGo").textContent = goLabel();
  renderGoals();
  if (!wkrStatus.enabled || n == null) c.replaceChildren();
  else if (!n && !wkrStatus.lessons) c.textContent = "Rien à revoir pour l'instant ✓";
  else if (!n) c.replaceChildren("Rien à revoir · ", el("b", "", String(wkrStatus.lessons)), plural(wkrStatus.lessons, "leçon").replace(/^\d+/, ""));
  else if (wkrStatus.lessons) c.replaceChildren(el("b", "", String(n)), plural(n, "review").replace(/^\d+/, "") + " · ", el("b", "", String(wkrStatus.lessons)), plural(wkrStatus.lessons, "leçon").replace(/^\d+/, ""));
  else c.replaceChildren(el("b", "", String(n)), (n > 1 ? " reviews t'attendent" : " review t'attend"));
  if (!wkrStatus.enabled) return;
  $("wkrEntryCount").textContent = (n == null ? "" : n ? plural(n, "review") + " disponible" + (n > 1 ? "s" : "") : "rien à revoir ✓")
    + (n != null && wkrStatus.lessons ? " · " + plural(wkrStatus.lessons, "leçon") : "");
  $("wkrEntryNote").textContent = pending.length || refused.length
    ? "En attente d'envoi : " + pending.length + " · refusés : " + refused.length
    : "Au clavier, ou en glissant sur téléphone.";
}

// Disponibilité (clé WaniKani dans les réglages du compte) et nombre de reviews ; envoie ce qui attend.
// `onlyIfKeyChanged` : après une synchro, seulement si la clé a changé (ajoutée, remplacée, oubliée).
let lastKey = null;
async function refreshWkReviews(onlyIfKeyChanged) {
  if (onlyIfKeyChanged === true && settings.wk === lastKey) return;
  if (settings.wk !== lastKey) $("wkrSendCheck").textContent = "";   // nouvelle clé : à revérifier
  lastKey = settings.wk;
  try {
    const r = await fetch("api/wk/status", { cache: "no-store", credentials: "same-origin" });
    if (!r.ok) return;   // pas connecté (pas encore) : on réessaiera à l'ouverture de l'écran
    const j = await r.json();
    wkrStatus = { known: true, enabled: !!j.enabled, reason: j.reason || "", available: wkrStatus.available, lessons: wkrStatus.lessons };
  } catch (e) { return; }
  $("wkrOff").textContent = wkrStatus.enabled ? "" : wkrStatus.reason;
  setHidden("wkrOff", wkrStatus.enabled);
  $("wkrGo").disabled = !wkrStatus.enabled;
  renderEntry();
  if (!wkrStatus.enabled) return;
  if (pending.length) flush();
  if (onScreen()) checkSend();   // problème de clé : dit dès l'ouverture de l'écran (réponse gardée par le serveur)
  await countReviews();
}
async function countReviews() {
  const count = what => api("assignments?immediately_available_for_" + what + "=true&hidden=false").then(j => j.total_count, () => null);
  [wkrStatus.available, wkrStatus.lessons] = await Promise.all([count("review"), count("lessons")]);
  renderEntry();
}

function openWkReviews() {
  showScreen("wkr");
  if (!S.on) { startView(); show("wkrHome"); }
  renderSendState();
  refreshWkReviews();
}

function initWkReviews() {
  loadOptions();
  document.querySelectorAll("#wkrStart [data-for]").forEach(g => g.querySelectorAll("[data-v]").forEach(b => {
    b.onclick = () => pick(Object.keys(SEL).find(k => SEL[k] === g.dataset.for), b.dataset.v);
  }));
  document.querySelectorAll("#wkrStart [data-edit]").forEach(b => { b.onclick = () => { flow.kind = "one"; step(b.dataset.edit); }; });
  $("wkrPrev").onclick = back;
  $("wkrRedo").onclick = () => { flow = { kind: "wiz", again: true, focus: true }; step("how"); };
  OPT.map(o => o[0]).forEach(id => $(id).addEventListener("change", () => { saveOptions(); syncPicks(); }));
  startView();
  initSwipe();
  $("wkrStart").onsubmit = startReal;
  $("wkrDemo").onclick = startDemo;
  $("wkrBack").onclick = () => { showScreen("home"); renderHome(); refreshWkReviews(); };   // nombre de reviews à jour
  $("wkrOpen").onclick = openWkReviews;
  $("menuWkr").onclick = () => { setAccountMenu(false); openWkReviews(); };
  $("wkrNext").onclick = () => S.lesson ? lzBegin() : newRound();
  $("wkrRetry").onclick = flush;
  $("wkrSendNow").onclick = flush;
  $("wkrPause").onclick = pause;
  $("wkrHome2").onclick = home;
  $("wkrQuit").onclick = home;
  $("wkrSwQuit").onclick = home;
  initLessons();
  document.querySelectorAll("#wkr .wkr-mute").forEach(b => { b.onclick = toggleSound; });
  renderSound();
  // Échap : seulement pendant une séance de cet écran.
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !e.isComposing && playing()) { e.preventDefault(); S.sheet ? closeSheet() : revert(); }
  });
  window.addEventListener("online", () => { if (wkrStatus.enabled) flush(); });
  window.addEventListener("pagehide", swCommit);   // page fermée juste après un dernier « bon » : il est gardé pour l'envoi
  renderSendState();   // la disponibilité est demandée une fois connecté (refreshWkReviews, appelé par sync.js)
}

window.initWkReviews = initWkReviews;
window.refreshWkReviews = refreshWkReviews;
})();
