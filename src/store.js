// Stockage de la progression : un fichier JSON par utilisateur dans data/users/.
//
// state = {
//   srs:   { kanji: [boîte, prochaineRévision, nbJustes, nbRatés] },
//   notes: { kanji: texte },
//   days:  ["AAAA-MM-JJ", …]   jours d’entraînement, pour la série (voir public/js/streak.js)
//   intro: { "AAAA-MM-JJ": [kanji, …] }   kanji découverts chaque jour, pour l'objectif (public/js/goal.js)
//   conf:  { "待持": [nombre, date] }   paires de kanji confondus (public/js/similar.js) ; par paire, la date la plus récente gagne
//   words: { mot: [1 connu | 0 pas connu, date] }   mots marqués à la main en lisant (public/js/reading.js) ; par mot, la date la plus récente gagne
//   reads: { "a628": [1|0, date], "a628:3": [1|0, date] }   textes de « Lire » finis, et morceaux lus ; la date la plus récente gagne
//   marks: { "a628": [morceau, date] }   marque-pages de « Lire » (0 = aucun) ; la date la plus récente gagne
//   settings: { skip: [niveaux exclus], goal, hard, wk: clé API WaniKani ou "", t }   réglages du compte ; t = date du changement, le plus récent gagne
//   t:     dernière mise à jour
// }
const fs = require("fs");
const path = require("path");
const { USERS_DIR } = require("./config");

const MAX_KEY_LENGTH = 4;      // un kanji fait 1 ou 2 unités UTF-16 ; on refuse les clés plus longues
const MAX_NOTE_LENGTH = 2000;
const MAX_ENTRIES = 3000;      // un peu plus que le nombre de kanji : évite qu'un compte remplisse le disque
const MAX_DAYS = 5000;         // ~13 ans d'entraînement quotidien
const DAY_FORMAT = /^\d{4}-\d{2}-\d{2}$/;
const MAX_INTRO_DAYS = 14;     // seul « aujourd'hui » sert à l'objectif
const MAX_INTRO_PER_DAY = 500;
const MAX_CONFUSIONS = 3000;
const MAX_WORDS = 10000;
const MAX_WORD_LENGTH = 30;
const MAX_READS = 30000;
const MAX_MARKS = 5000;

fs.mkdirSync(USERS_DIR, { recursive: true });

const cache = new Map();       // userId → state, pour ne pas relire le fichier à chaque requête

// L'identifiant Google est numérique ; on le vérifie quand même avant d'en faire un nom de fichier.
function fileOf(userId) {
  if (!/^[\w-]{1,64}$/.test(userId)) throw new Error("identifiant invalide");
  return path.join(USERS_DIR, userId + ".json");
}

function getState(userId) {
  if (cache.has(userId)) return cache.get(userId);
  let state = { srs: {}, notes: {}, days: [], intro: {}, conf: {}, words: {}, reads: {}, marks: {}, settings: null, t: 0 };
  try {
    state = Object.assign(state, JSON.parse(fs.readFileSync(fileOf(userId), "utf8")));
  } catch (e) {
    // Pas encore de fichier (première connexion) : état vide.
  }
  cache.set(userId, state);
  return state;
}

// Écriture atomique : fichier temporaire puis renommage, pour ne jamais laisser un JSON à moitié écrit.
function save(userId, state) {
  const file = fileOf(userId), tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

const isValidEntry = e => Array.isArray(e) && e.length === 4 && e.every(Number.isFinite);

// Paire de deux kanji différents, nombre de confusions et date.
const isValidConfusion = (pair, e) => [...pair].length === 2 && pair.length <= MAX_KEY_LENGTH && Array.isArray(e) && e.length === 2
  && Number.isInteger(e[0]) && e[0] >= 0 && e[0] <= 1e6 && Number.isFinite(e[1]);

const isDated = (e, max) => Array.isArray(e) && e.length === 2 && Number.isInteger(e[0]) && e[0] >= 0 && e[0] <= max && Number.isFinite(e[1]);
const isValidWord = (word, e) => word !== "__proto__" && word.length > 0 && word.length <= MAX_WORD_LENGTH && isDated(e, 1);
const isValidRead = (key, e) => /^[asw]\d{1,10}(:\d{1,5})?$/.test(key) && isDated(e, 1);
const isValidMark = (id, e) => /^[asw]\d{1,10}$/.test(id) && isDated(e, 1e5);

// { clé: [valeur, date] } : pour chaque clé valide, la date la plus récente gagne. Au-delà de `max` clés, plus de nouvelles.
function mergeLatest(current, incoming, isValid, max) {
  let count = Object.keys(current).length;
  for (const key of Object.keys(incoming || {})) {
    const e = incoming[key], had = Object.hasOwn(current, key);
    if (!isValid(key, e) || (!had && count >= max)) continue;
    if (!had) count++;
    if (!had || e[1] > current[key][1]) current[key] = e;
  }
}

const isValidSettings = s => !!s && typeof s === "object"
  && Array.isArray(s.skip) && s.skip.length <= 5 && s.skip.every(n => Number.isInteger(n) && n >= 1 && n <= 5)
  && Number.isInteger(s.goal) && s.goal >= 1 && s.goal <= 100
  && typeof s.hard === "boolean" && Number.isFinite(s.t)
  && (s.wk === undefined || (typeof s.wk === "string" && /^[\w-]{0,64}$/.test(s.wk)));

// Garde l'entrée qui a le plus de révisions (à égalité, la prochaine révision la plus tardive).
// Même règle que côté navigateur (public/js/srs.js).
function isNewer(incoming, current) {
  if (!current) return true;
  const nIn = incoming[2] + incoming[3], nCur = current[2] + current[3];
  return nIn > nCur || (nIn === nCur && incoming[1] > current[1]);
}

// Fusionne l'état envoyé par un appareil dans celui de l'utilisateur, puis sauvegarde.
function merge(userId, incoming) {
  const state = getState(userId);
  if (incoming.reset) { state.srs = {}; state.intro = {}; state.conf = {}; state.words = {}; state.reads = {}; state.marks = {}; }

  const advanced = new Set();   // kanji pour lesquels cet appareil apporte du nouveau (voir « Kanji découverts »)
  for (const k of Object.keys(incoming.srs || {})) {
    const entry = incoming.srs[k];
    if (k.length > MAX_KEY_LENGTH || !isValidEntry(entry)) continue;
    if (!state.srs[k] && Object.keys(state.srs).length >= MAX_ENTRIES) continue;
    if (isNewer(entry, state.srs[k])) { state.srs[k] = entry; advanced.add(k); }
  }

  // Une note vide côté appareil supprime la note du serveur.
  for (const k of Object.keys(incoming.notes || {})) {
    const note = incoming.notes[k];
    if (k.length > MAX_KEY_LENGTH || typeof note !== "string") continue;
    if (!note.trim()) { delete state.notes[k]; continue; }
    if (!state.notes[k] && Object.keys(state.notes).length >= MAX_ENTRIES) continue;
    state.notes[k] = note.slice(0, MAX_NOTE_LENGTH);
  }

  // Jours d'entraînement : union des deux listes (on ne perd jamais un jour), les plus récents gardés.
  if (Array.isArray(incoming.days)) {
    const valid = incoming.days.filter(d => typeof d === "string" && DAY_FORMAT.test(d));
    state.days = [...new Set([...state.days, ...valid])].sort().slice(-MAX_DAYS);
  }

  // Kanji découverts par jour : union des listes, seuls les derniers jours sont gardés.
  // Un kanji n'est accepté que s'il y est déjà, ou si l'appareil apporte vraiment du nouveau pour lui (entrée qui
  // gagne la fusion : kanji jamais vu, ou remis à réviser à la main). Un appareil en retard (qui n'a pas encore reçu
  // la progression des autres) ne peut donc pas compter comme « découverts » des kanji
  // déjà connus (ce qui remplissait l'objectif du jour sans rien apprendre).
  if (incoming.intro && typeof incoming.intro === "object") {
    for (const d of Object.keys(incoming.intro)) {
      const list = incoming.intro[d];
      if (!DAY_FORMAT.test(d) || !Array.isArray(list)) continue;
      const already = new Set(state.intro[d] || []);
      const valid = list.filter(k => typeof k === "string" && k.length > 0 && k.length <= MAX_KEY_LENGTH
        && (already.has(k) || advanced.has(k)));
      if (!valid.length && !state.intro[d]) continue;
      state.intro[d] = [...new Set([...(state.intro[d] || []), ...valid])].slice(0, MAX_INTRO_PER_DAY);
    }
    for (const d of Object.keys(state.intro).sort().slice(0, -MAX_INTRO_DAYS)) delete state.intro[d];
  }

  for (const pair of Object.keys(incoming.conf || {})) {
    const e = incoming.conf[pair], current = state.conf[pair];
    if (!isValidConfusion(pair, e) || (!current && Object.keys(state.conf).length >= MAX_CONFUSIONS)) continue;
    if (!current || e[1] > current[1]) state.conf[pair] = e;
  }

  mergeLatest(state.words, incoming.words, isValidWord, MAX_WORDS);
  mergeLatest(state.reads, incoming.reads, isValidRead, MAX_READS);
  mergeLatest(state.marks, incoming.marks, isValidMark, MAX_MARKS);

  // Réglages : on garde les plus récents.
  const s = incoming.settings;
  if (isValidSettings(s) && (!state.settings || s.t > state.settings.t)) {
    state.settings = { skip: [...new Set(s.skip)], goal: s.goal, hard: s.hard,
      wk: s.wk !== undefined ? s.wk : (state.settings && state.settings.wk) || "",   // appareil sans clé connue (ancienne version) : on garde la clé
      t: s.t };
  }

  state.t = Date.now();
  save(userId, state);
  return state;
}

module.exports = { getState, merge };
