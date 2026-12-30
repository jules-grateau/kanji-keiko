// Reviews WaniKani : plusieurs cartes à la fois, sens (anglais) et lecture à taper sur la même carte.
// Écran #wkr de index.html, style dans css/wk-reviews.css. Conversion romaji → kana : js/vendor/wanakana.min.js.
//
// Tout passe par le serveur (api/wk/…, voir src/wanikani.js), qui appelle WaniKani avec la clé de Réglages → WaniKani,
// lue dans les réglages du compte : la page ne l'envoie pas. Pour enregistrer des reviews, la clé doit avoir la
// permission reviews:create.
//
// Déroulé :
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
// Ces reviews ne touchent pas à la progression d'écriture (progress, settings…) et ne sont pas synchronisées.

(() => {
"use strict";

const API = "api/wk/v2/";
const KEY_PENDING = "kk-wkr-pending";   // reviews pas encore enregistrées sur WaniKani
const KEY_REFUSED = "kk-wkr-refused";   // reviews refusées par WaniKani, avec le motif
const KEY_OPT = "kk-wkr-options";       // réglages de l'écran, sur cet appareil
const SEND_RETRY_MS = 30000;            // nouvel essai d'envoi tant que WaniKani ou le réseau ne répond pas

const KIND = { radical: "Radical", kanji: "Kanji", vocabulary: "Vocabulaire", kana_vocabulary: "Vocabulaire kana" };
const STG = ["Leçon", "Apprentice 1", "Apprentice 2", "Apprentice 3", "Apprentice 4", "Guru 1", "Guru 2", "Master", "Enlightened", "Burned"];

const S = {
  queue: [], tiles: [], demo: false, level: 0, rounds: 0, goal: 0, given: 0,
  log: [], last: null, back: [], passed: 0, seen: [], ms: 0, sent: 0, old: [], pool: new Map(),
};
let pending = load(KEY_PENDING, []);
let refused = load(KEY_REFUSED, []);
let wkrStatus = { known: false, enabled: false, reason: "", available: null };
let sending = false, sendErr = "", retryTimer = null, clockTimer = null, pauseTimer = null;

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const part = id => ["wkrHome", "wkrPlay", "wkrDone"].forEach(x => setHidden(x, x !== id));
const onScreen = () => !$("wkr").classList.contains("hide");
const playing = () => onScreen() && !$("wkrPlay").classList.contains("hide");

// ---------- API (par le serveur) ----------

// Messages selon le code HTTP renvoyé par WaniKani (le serveur le transmet dans `wk`).
const WK_MSG = {
  401: "WaniKani refuse ta clé (Réglages → WaniKani) : supprimée ou mal copiée.",
  403: "Ta clé WaniKani peut lire tes reviews mais pas les enregistrer. Sur wanikani.com → Settings → API Tokens, crée une clé avec la permission reviews:create, puis remplace l'ancienne dans Réglages → WaniKani.",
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

async function loadQueue() {
  const user = (await api("user")).data;
  S.level = user.level;
  if (user.current_vacation_started_at)
    throw new Error("Ton compte WaniKani est en mode vacances : il refuse les reviews. Désactive-le dans tes réglages WaniKani.");
  const max = user.subscription ? user.subscription.max_level_granted : 60;
  const waiting = new Set(pending.map(p => p.assignment_id));
  const as = (await all("assignments?immediately_available_for_review=true")).filter(a => !waiting.has(a.id) && !a.data.hidden);
  if (!as.length) return [];
  const ids = as.map(a => a.data.subject_id);
  const [subs, mats] = await Promise.all([byIds("subjects", "ids", ids), byIds("study_materials", "subject_ids", ids)]);
  S.pool = new Map();
  const sm = new Map(subs.map(s => [s.id, s])), mm = new Map(mats.map(m => [m.data.subject_id, m.data.meaning_synonyms || []]));
  subs.forEach(x => S.pool.set(x.id, conv(x)));
  return as.filter(a => sm.has(a.data.subject_id)).map(a => {
    const i = S.pool.get(a.data.subject_id);
    return Object.assign(i, { aid: a.id, stage: a.data.srs_stage, extra: i.extra.concat(mm.get(i.id) || []) });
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
    mm: d.meaning_mnemonic, rm: d.reading_mnemonic,
  };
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
  ].map(i => ({ level: 1, stage: 3, extra: [], black: [], sim: [], am: [], ...i }));
}

// ---------- Choix des items ----------

function arrange(q, order) {
  shuffle(q);
  const rank = { radical: 0, kanji: 1, vocabulary: 2, kana_vocabulary: 2 };
  if (order === "level") q.sort((a, b) => (b.level === S.level) - (a.level === S.level) || rank[a.type] - rank[b.type]);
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

// Prochain item de la file qui n'est ni un composant ni un composé d'une carte affichée.
function take() {
  const on = S.tiles.filter(Boolean).map(t => t.it);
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
  const n = +$("wkrSize").value;
  S.goal = Math.min(+$("wkrGoal").value, S.queue.length);
  S.given = 0; S.log = []; S.last = null; S.back = []; S.passed = 0; S.seen = []; S.ms = 0;
  S.tiles = Array(n).fill(null);
  $("wkrGrid").replaceChildren(...S.tiles.map(() => el("div", "wkr-slot")));
  $("wkrLast").textContent = "";
  S.sent = 0; S.old = []; S.startedAt = Date.now();
  renderSendState();
  show("wkrPlay");
  refill();
  status();
  focusNext(null);
  clock();
}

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
    rest.i.focus();
    return;
  }
  S.last = o;
  fs.filter(x => x.st === "held").concat(o).forEach(reveal);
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
  if (ok) {
    t.end = true;
    S.log.push(t);
    if (!S.demo) {
      pending.push({ assignment_id: t.it.aid, incorrect_meaning_answers: t.miss.m, incorrect_reading_answers: t.miss.r, label: t.it.chars || "radical " + t.it.meanings[0] });
      savePending();
      flush();
    }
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
    if (!fields().some(x => x.i === document.activeElement && (x.st === "open" || x.st === "bad"))) focusNext(null);
    status();
  }, ok ? 450 : 300);
}

function status() {
  const d = S.log.length;
  $("wkrCount").textContent = d + " / " + S.goal;
  $("wkrFill").style.width = 100 * d / S.goal + "%";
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
function stats() { fillStats("wkrLive", [["Réussite", rate()], ["Sans faute", clean()], ["Temps", mmss(S.ms)], ["Items / min", perMin()], ["Fin estimée", eta()]]); }
// Chronomètre : il s'arrête quand l'onglet est caché.
function clock() {
  clearInterval(clockTimer);
  let last = Date.now();
  clockTimer = setInterval(() => {
    const n = Date.now();
    if (!playing()) return clearInterval(clockTimer);
    if (!document.hidden) S.ms += n - last;
    last = n;
    stats();
  }, 1000);
}

// ---------- Récap : à quoi ressemble ce que tu as raté ----------

const same = (a, b) => a === b || (b.length > 5 && lev(a, b) <= 1);
const hit = (c, w) => w.k === "m" ? c.meanings.concat(c.extra).some(m => same(norm(w.v), norm(m))) : c.readings.some(r => hira(r.r) === w.v);
// Va chercher les kanji qui partagent des radicaux, et les mots qui partagent un kanji.
async function widen(its) {
  if (S.demo) return;
  const need = async ids => {
    ids = [...new Set(ids)].filter(i => !S.pool.has(i));
    if (ids.length) (await byIds("subjects", "ids", ids)).forEach(x => S.pool.set(x.id, conv(x)));
  };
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
    const p = el("p", "", "Tu as répondu ");
    t.wrong.forEach((w, n) => { if (n) p.append(", "); p.append(el("s", "", w.v)); });
    b.append(p);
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

// Envoie une review. Renvoie la réponse de WaniKani, ou { already } si c'était déjà fait.
// Lève une erreur : `refused` = WaniKani a dit non (on passe à la suite), sinon on réessaiera plus tard.
async function register(p) {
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
      if ("already" in j) S.old.push(p.label + (j.already ? " (prochaine review : " + when(j.already) + ")" : ""));
      else {
        S.sent++;
        const a = j && j.resources_updated && j.resources_updated.assignment;
        if (t && a) $("wkrLast").textContent = p.label + " : " + (STG[t.it.stage] || "") + " → " + (STG[a.data.srs_stage] || "");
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
  if (live) out.push(plural(S.sent, "résultat") + " enregistré" + (S.sent > 1 ? "s" : "") + " sur WaniKani.");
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
  $("wkrPlayErr").textContent = playErr;
  setHidden("wkrPlayErr", !playErr);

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

// ---------- Avant la séance : la clé a-t-elle la permission reviews:create ? ----------

const NO_PERMISSION = "Ta clé WaniKani peut lire tes reviews mais pas les enregistrer : il lui manque la permission reviews:create. "
  + "Sur wanikani.com → Settings → API Tokens, crée une clé en cochant reviews:create, puis remplace l'ancienne dans Réglages → WaniKani.";

// Demande au serveur (voir canSend dans src/wanikani.js). Renvoie "" si on peut envoyer, sinon le message,
// affiché sur l'écran de départ (rien si tout va bien).
async function checkSend() {
  let why = "";
  try {
    const j = await api("api/wk/can-send");
    why = j.ok ? "" : j.wk === 403 ? NO_PERMISSION : j.wk === 401 ? WK_MSG[401]
      : "Impossible de vérifier ta clé : WaniKani a répondu " + j.wk + (j.error ? " (« " + j.error + " »)" : "") + ".";
  } catch (e) {
    why = e.message;
  }
  $("wkrSendCheck").textContent = why;
  return why;
}

// ---------- Fin de séance ----------

function end() {
  if (!playing()) return;
  S.rounds++;
  const miss = S.log.filter(missed), n = S.log.length, left = S.queue.length;
  $("wkrDTitle").textContent = (n - miss.length) + " sur " + n + " du premier coup";
  $("wkrRingN").textContent = (n - miss.length) + "/" + n;
  $("wkrRing").style.setProperty("--wkr-p", n ? 100 * (n - miss.length) / n : 0);
  $("wkrDText").textContent = (left ? "Il reste " + plural(left, "item") + ". À ce rythme, tu auras tout fini dans " + dur(left * S.ms / n) + ". " : "Plus rien à revoir pour l'instant. ")
    + (left && S.rounds % 2 === 0 ? "Deux sessions d'affilée : lève-toi deux minutes avant la suite." : "");
  fillStats("wkrDStats", [["Réussite", rate()], ["Sans faute", clean()], ["Temps", mmss(S.ms)], ["Items / min", perMin()], ["Erreurs", String(miss.reduce((a, t) => a + t.wrong.length, 0))]]);
  recap(miss, S.demo);
  if (miss.length && !S.demo) {
    const log = S.log, w = el("p", "note", "Recherche des kanji proches…");
    $("wkrRecap").append(w);
    widen(miss.map(t => t.it)).then(() => { if (log === S.log) recap(miss, true); }).catch(() => { w.textContent = "Les kanji proches n'ont pas pu être chargés."; });
  }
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
  clearInterval(pauseTimer);
  clearInterval(clockTimer);
  S.queue = [];
  S.log = [];
  S.tiles = [];
  $("wkrGrid").replaceChildren();
  show("wkrHome");
  renderSendState();
  if (wkrStatus.enabled) countReviews();   // nombre à jour sur l'écran de départ
}

// ---------- Démarrage ----------

const err = m => { $("wkrErr").textContent = m; setHidden("wkrErr", !m); };

function saveOptions() {
  save(KEY_OPT, { size: $("wkrSize").value, order: $("wkrOrder").value, goal: $("wkrGoal").value, gap: $("wkrGap").value });
}
function loadOptions() {
  const o = load(KEY_OPT, null);
  if (!o) return;
  for (const [id, k] of [["wkrSize", "size"], ["wkrOrder", "order"], ["wkrGoal", "goal"], ["wkrGap", "gap"]]) {
    if (o[k] && [...$(id).options].some(x => x.value === String(o[k]))) $(id).value = o[k];
  }
}
// Réglages en pastilles : le <select> (caché) garde la valeur et la sauvegarde, les boutons le pilotent.
const OPT_IDS = ["wkrSize", "wkrGoal", "wkrOrder", "wkrGap"];
function buildChips() {
  for (const id of OPT_IDS) {
    const s = $(id), g = el("div", "wkr-chips");
    g.setAttribute("role", "group");
    g.setAttribute("aria-labelledby", id + "L");
    for (const o of s.options) {
      const b = el("button", "", o.textContent);
      b.type = "button";
      b.dataset.v = o.value;
      b.onclick = () => { s.value = o.value; s.dispatchEvent(new Event("change")); };
      g.append(b);
    }
    s.hidden = true;
    s.after(g);
    s.addEventListener("change", syncChips);
  }
  syncChips();
}
function syncChips() {
  for (const id of OPT_IDS) {
    const v = $(id).value;
    $(id).nextElementSibling.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", b.dataset.v === v));
  }
}
// Bouton de départ : « Commencer · N » dès que le nombre de reviews est connu.
const goLabel = () => wkrStatus.available ? "Commencer · " + wkrStatus.available : "Charger mes reviews";

function begin(q) {
  S.rounds = 0;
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
    const q = await loadQueue();
    if (q.length) { begin(q); if (before) $("wkrLast").textContent = plural(before, "résultat") + " en attente envoyé" + (before > 1 ? "s" : ""); }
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
  begin(d);
}

// Panneau de l'accueil : visible seulement si la fonctionnalité est disponible pour ce compte.
function renderEntry() {
  setHidden("wkrEntry", !wkrStatus.enabled);
  const n = wkrStatus.available, c = $("wkrHomeCount");
  if (!$("wkrGo").disabled || !wkrStatus.enabled) $("wkrGo").textContent = goLabel();
  if (!wkrStatus.enabled || n == null) c.replaceChildren();
  else if (!n) c.textContent = "Rien à revoir pour l'instant ✓";
  else c.replaceChildren(el("b", "", String(n)), (n > 1 ? " reviews t'attendent" : " review t'attend"));
  if (!wkrStatus.enabled) return;
  $("wkrEntryCount").textContent = n == null ? "" : n ? plural(n, "review") + " disponible" + (n > 1 ? "s" : "") : "rien à revoir ✓";
  $("wkrEntryNote").textContent = pending.length || refused.length
    ? "En attente d'envoi : " + pending.length + " · refusés : " + refused.length
    : "Plusieurs cartes à la fois, sens et lecture sur la même carte.";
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
    wkrStatus = { known: true, enabled: !!j.enabled, reason: j.reason || "", available: wkrStatus.available };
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
  try {
    const j = await api("assignments?immediately_available_for_review=true&hidden=false");
    wkrStatus.available = j.total_count;
  } catch (e) { wkrStatus.available = null; }
  renderEntry();
}

function openWkReviews() {
  showScreen("wkr");
  if (!S.tiles.length) show("wkrHome");
  renderSendState();
  refreshWkReviews();
}

function initWkReviews() {
  loadOptions();
  buildChips();
  $("wkrStart").onsubmit = startReal;
  $("wkrDemo").onclick = startDemo;
  $("wkrBack").onclick = () => { showScreen("home"); renderHome(); refreshWkReviews(); };   // nombre de reviews à jour
  $("wkrOpen").onclick = openWkReviews;
  $("menuWkr").onclick = () => { setAccountMenu(false); openWkReviews(); };
  $("wkrNext").onclick = newRound;
  $("wkrRetry").onclick = flush;
  $("wkrSendNow").onclick = flush;
  $("wkrPause").onclick = pause;
  $("wkrHome2").onclick = home;
  $("wkrQuit").onclick = home;
  ["wkrSize", "wkrOrder", "wkrGoal", "wkrGap"].forEach(id => $(id).addEventListener("change", saveOptions));
  // Échap : seulement pendant une séance de cet écran.
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !e.isComposing && playing()) { e.preventDefault(); revert(); }
  });
  window.addEventListener("online", () => { if (wkrStatus.enabled) flush(); });
  renderSendState();   // la disponibilité est demandée une fois connecté (refreshWkReviews, appelé par sync.js)
}

window.initWkReviews = initWkReviews;
window.refreshWkReviews = refreshWkReviews;
})();
