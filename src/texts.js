// Textes de l'écran « Lire » : recherche selon les mots connus, et textes à la demande.
//
// Les textes sont dans un dépôt à part (TEXTS_URL, voir scripts/build-texts.js pour les formats). Le serveur charge l'index
// au démarrage ; chaque texte est téléchargé la première fois qu'on l'ouvre, puis gardé dans DATA_DIR/texts.
//
//   POST /api/texts   { action, key, known?, … } → résultat (409 { need: "known" } : renvoyer avec les mots connus)
//     pick : { min, len, src, seen }                 → { found: { work, from, to, share, below? } | null }
//     list : { src, level, query, done, offset, ids } → { total, works: [{ …, share }], started: [works de `ids`] }
//     pack : { min, count, have }                     → { works } à garder pour le hors ligne
//   GET /data/texts/<id>.json  → le texte
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { wordChecker, knownShare, passagesOf, choosePassage, isReadUnit } = require("../public/js/known-words");

const RETRY = 30000;           // index introuvable : nouvel essai au plus toutes les 30 s
const MAX_PROFILES = 50;       // mots connus gardés en mémoire, pour les derniers comptes actifs
const PAGE = 20;
const PACK_MAX = 50, PACK_UNITS = 60;   // hors ligne : textes courts d'abord, pour varier

const plain = s => String(s || "").normalize("NFKC").replace(/\s/g, "").toLowerCase();

function createTexts({ url, dir, readsOf }) {
  const own = path.join(dir, crypto.createHash("sha256").update(url).digest("hex").slice(0, 16));   // un dossier par version
  const profiles = new Map();  // compte → { key, stages, shares }
  const pending = new Map();   // textes en cours de téléchargement
  let words = null, works = [], byId = new Map(), loading = null, failedAt = 0;

  async function cached(name) {
    const file = path.join(own, name);
    try { return await fs.promises.readFile(file); } catch (e) {}
    const res = await fetch(url + name, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`${name} : HTTP ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    if (body[0] !== 0x1f || body[1] !== 0x8b) throw new Error(name + " : fichier inattendu");
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + "." + crypto.randomBytes(4).toString("hex");
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, file);
    return body;
  }

  async function loadIndex() {
    const text = zlib.gunzipSync(await cached("index.ndjson.gz")).toString("utf8");
    let at = text.indexOf("\n");
    const list = JSON.parse(text.slice(0, at)), all = [];
    while (at >= 0) {
      const next = text.indexOf("\n", at + 1), { blocks, ...info } = JSON.parse(text.slice(at + 1, next < 0 ? undefined : next));
      all.push({ info, search: plain(info.title + info.author + (info.translator || "")), blocks: blocks.map(([start, ...units]) => [start, ...units.map(u => Uint32Array.from(u))]) });
      at = next;
    }
    works = all;
    byId = new Map(all.map(w => [w.info.id, w]));
    words = list;
    // Copies d'une version précédente des textes : plus utiles.
    for (const name of await fs.promises.readdir(dir)) if (/^[0-9a-f]{16}$/.test(name) && path.join(dir, name) !== own) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
  }

  function load() {
    if (words || loading || Date.now() - failedAt < RETRY) return loading;
    loading = loadIndex().catch(e => { failedAt = Date.now(); console.error("Textes de « Lire » :", e.message); }).finally(() => { loading = null; });
    return loading;
  }

  const isList = (list, max, ok) => Array.isArray(list) && list.length <= max && list.every(ok);
  const isText = s => typeof s === "string" && s.length <= 50;
  const isStage = n => Number.isInteger(n) && n >= 1 && n <= 9;
  const isKnown = k => !!k && typeof k === "object" && isList(k.vocab, 20000, v => Array.isArray(v) && isText(v[0]) && isText(v[1]) && isStage(v[2]))
    && isList(k.kanji, 5000, v => Array.isArray(v) && isText(v[0]) && isList(v[1], 50, isText) && isStage(v[2]))
    && !!k.marks && typeof k.marks === "object" && Object.values(k.marks).every(n => n === 0 || n === 1);

  // Mots connus de ce compte : envoyés seulement quand ils changent (`key` les identifie).
  function profileOf(user, body) {
    let p = profiles.get(user.id);
    if (isKnown(body.known)) {
      const check = wordChecker(body.known), stages = Uint8Array.from(words, ([w, r]) => check(w, r));
      p = { key: body.key, stages, shares: new Map(works.map(w => [w, knownShare(w.blocks.flatMap(b => b.slice(1)), stages)])) };
    }
    if (!p || p.key !== body.key) return null;
    profiles.delete(user.id);
    profiles.set(user.id, p);   // le plus récent à la fin
    if (profiles.size > MAX_PROFILES) profiles.delete(profiles.keys().next().value);
    return p;
  }

  const actions = {
    pick(p, reads, { min, len, src, seen }) {
      const skip = new Set(Array.isArray(seen) ? seen.slice(-500) : []), size = [1, 2, 4].includes(len) ? len : 1;
      const found = choosePassage(works.filter(w => !src || w.info.src === src).map(w =>
        passagesOf(w.info, w.blocks, p.stages, size, unit => skip.has(w.info.id + ":" + unit) || isReadUnit(reads, w.info.id, unit))), +min || 0);
      return { found };
    },
    list(p, reads, { src, level, query, done, offset, ids }) {
      const q = plain(query).slice(0, 100), row = w => ({ ...w.info, share: p.shares.get(w) });
      const list = works.filter(w => (!src || w.info.src === src) && (!level || Math.min(4, w.info.jlpt) === level) && w.search.includes(q)
        && (!done || (done === "yes") === isReadUnit(reads, w.info.id, -1))).sort((a, b) => p.shares.get(b) - p.shares.get(a));
      const from = Number.isInteger(offset) && offset > 0 ? offset : 0;
      return { total: list.length, works: list.slice(from, from + PAGE).map(row),
        started: (Array.isArray(ids) ? ids.slice(0, 20) : []).map(id => byId.get(id)).filter(Boolean).map(row) };
    },
    pack(p, reads, { min, count, have }) {
      const skip = new Set(Array.isArray(have) ? have : []);
      const list = works.filter(w => w.info.n <= PACK_UNITS && !skip.has(w.info.id) && !isReadUnit(reads, w.info.id, -1));
      const near = list.filter(w => p.shares.get(w) * 100 >= min).map(w => [Math.random(), w]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
      const rest = list.filter(w => p.shares.get(w) * 100 < min).sort((a, b) => p.shares.get(b) - p.shares.get(a));
      return { works: [...near, ...rest].slice(0, Math.min(PACK_MAX, +count || 0)).map(w => ({ ...w.info, share: p.shares.get(w) })) };
    },
  };

  function search(user, body, send, res) {
    if (!words) { load(); return send(res, 503, { error: "textes en cours de préparation" }); }
    if (!body || !Object.hasOwn(actions, body.action) || !isText(body.key)) return send(res, 400, { error: "demande invalide" });
    const profile = profileOf(user, body);
    if (!profile) return send(res, 409, { need: "known" });
    send(res, 200, actions[body.action](profile, readsOf(user), body));
  }

  async function sendText(id, send, res) {
    if (!words) { load(); return send(res, 503, { error: "textes en cours de préparation" }); }
    if (!byId.has(id)) return send(res, 404, { error: "introuvable" });
    const name = `texts/${id}.json.gz`;
    try {
      if (!pending.has(name)) pending.set(name, cached(name).finally(() => pending.delete(name)));
      const body = await pending.get(name);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Encoding": "gzip", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(body);
    } catch (e) {
      console.error("Textes de « Lire » :", e.message);
      send(res, 502, { error: "texte injoignable" });
    }
  }

  return { load, search, sendText };
}

module.exports = { createTexts };
