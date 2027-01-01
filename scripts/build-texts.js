#!/usr/bin/env node
// Construit les textes de l'écran « Lire » : de vrais textes japonais, découpés en mots.
//   npm install --no-save kuromoji && node scripts/build-texts.js ../kanji-keiko-textes
// Ils ne sont pas dans ce dépôt (trop lourds) mais dans https://github.com/jules-grateau/kanji-keiko-textes :
// le serveur (src/texts.js) y lit l'index, puis chaque texte quand on l'ouvre. Après une mise à jour,
// changer TEXTS_URL dans src/config.js (numéro du commit : l'index et les textes vont ensemble).
// ONLY=a628,s0001 : seulement ces textes (c'est ainsi qu'est fait test/fixtures/texts).
//
// Sources (rien n'est écrit ni résumé par l'appli) :
// - Aozora Bunko : livres pour la jeunesse, romans et nouvelles du domaine public, en orthographe moderne. Texte intégral.
// - Storybooks Japan (Global Storybooks) : contes illustrés traduits en japonais, CC BY. Texte intégral.
// - Wikipédia en japonais : articles de qualité, CC BY-SA 4.0. Le début de chaque article.
// Découpe en mots : kuromoji (dictionnaire IPADIC). Lectures : furigana du livre quand il y en a, sinon kuromoji
// (il peut se tromper). Niveau JLPT des mots : listes de Jonathan Waller (pas de liste officielle). Sens : JMdict (EDRDG, CC BY-SA 4.0).
//
// index.ndjson.gz, pour le serveur : 1re ligne, tous les mots [[mot, lecture], …] ; puis une ligne par texte
//   { id, src, title, author, …, n, jlpt, blocks }. jlpt : niveau du texte entier, celui où LEVEL_SHARE des mots classés
//   sont de ce niveau ou plus faciles. blocks : [[premier morceau, [n° de mots], …], …], groupes de BLOCK morceaux
//   qui se suivent, pour choisir un extrait.
// texts/<id>.json.gz, pour l'appli : { units: [texte, …], words: [[mot, lecture, niveau JLPT 5..1 ou 0, sens], …] }.
//   Dans le texte, chaque mot en kanji est noté {écrit|lecture|n°}, n° dans « words » de ce fichier ; sans n° : nom
//   propre (furigana, mais pas compté comme mot à connaître).
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..");
const OUT = path.resolve(process.argv[2] || path.join(ROOT, "../kanji-keiko-textes"));
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const CACHE = path.join(os.tmpdir(), "kanji-keiko-sources");
const AOZORA_LIST = "https://www.aozora.gr.jp/index_pages/list_person_all_extended_utf8.zip";
const STORYBOOKS = "https://global-asp.github.io/storybooks-japan/";
const WIKIPEDIA = "https://ja.wikipedia.org/w/api.php?format=json&action=query&";
const JMDICT = "http://ftp.edrdg.org/pub/Nihongo/JMdict_e.gz";   // comme scripts/build-data.js

const JLPT = n => `https://raw.githubusercontent.com/jamsinclair/open-anki-jlpt-decks/1ad66734417aca9dbcca6b2d5ee440cb13ab3ba0/src/n${n}.csv`;   // idem

const LEVEL_SHARE = 0.9;       // comme READ_LEVEL_SHARE dans js/reading.js
const MAX_CHARS = 600000;      // au-delà : laissé de côté
const WIKI_UNITS = 12;         // morceaux gardés par article
const UNIT = 230;              // caractères par morceau, environ
const BLOCK = 4, MAX_BLOCKS = 8;

// ---------- Téléchargement (gardé en cache, 3 à la fois au plus) ----------

async function cached(name, url) {
  const file = path.join(CACHE, name);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const get = () => fetch(url, { headers: { "User-Agent": "kanji-keiko-build/1.0" }, signal: AbortSignal.timeout(60000) });
    let res = await get();
    for (let i = 0; res.status === 429 && i < 5; i++) {   // trop de requêtes : on attend ce que le site demande
      await new Promise(r => setTimeout(r, 1000 * Math.min(120, +res.headers.get("retry-after") || 20)));
      res = await get();
    }
    if (!res.ok) throw new Error(`${url} : HTTP ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return fs.readFileSync(file);
}
async function pool(items, run, size = 3) {
  const out = [], queue = [...items.entries()];
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) {
      const [i, item] = queue.shift();
      try { out[i] = await run(item); } catch (e) { console.warn("Ignoré :", e.message); }
    }
  }));
  return out.filter(Boolean);
}

// Premier fichier d'une archive zip dont le nom finit par `ext`.
function unzip(b, ext) {
  let end = b.length - 22;
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--;
  let p = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
    const name = b.toString("latin1", p + 46, p + 46 + b.readUInt16LE(p + 28)).toLowerCase();
    if (name.endsWith(ext)) {
      const at = b.readUInt32LE(p + 42), start = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
      const data = b.subarray(start, start + b.readUInt32LE(p + 20));
      return b.readUInt16LE(p + 10) ? zlib.inflateRawSync(data) : data;
    }
    p += 46 + b.readUInt16LE(p + 28) + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  throw new Error("archive sans " + ext);
}

const csvRow = line => [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map(m => m[1].replace(/^"|"$/g, "").replace(/""/g, '"'));
const unescapeHtml = s => s.replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();

const wanted = id => !ONLY || ONLY.includes(id);

// ---------- Sources : chacune renvoie [{ id, src, title, author, url, …, text }] ----------

async function aozora() {
  const [head, ...rows] = unzip(await cached("aozora-list.zip", AOZORA_LIST), ".csv").toString("utf8").replace(/^\ufeff/, "").trim().split(/\r?\n/).map(csvRow);
  const col = name => head.indexOf(name);
  const works = new Map();
  for (const r of rows) {
    const get = name => r[col(name)];
    // Domaine public : l'œuvre et toutes les personnes (auteur, traducteur).
    const free = get("作品著作権フラグ") === "なし" && get("人物著作権フラグ") === "なし";
    const w = works.get(get("作品ID")) || { free: true, people: {} };
    works.set(get("作品ID"), w);
    w.free = w.free && free;
    (w.people[get("役割フラグ")] = w.people[get("役割フラグ")] || []).push((get("姓") + " " + get("名")).trim());
    w.keep = /K9|^NDC 913/.test(get("分類番号")) && get("文字遣い種別") === "新字新仮名" && /^https?:\/\/www\.aozora\.gr\.jp\/.*\.zip$/.test(get("テキストファイルURL"));
    Object.assign(w, { num: +get("作品ID"), title: get("作品名") + (get("副題") ? " " + get("副題") : ""), zip: get("テキストファイルURL"),
      url: get("図書カードURL"), full: get("XHTML/HTMLファイルURL"), year: +(get("初出").match(/\b(1[89]\d\d|20\d\d)/) || [])[1] || 0 });
  }
  const picked = [...works.values()].filter(w => w.keep && w.free && w.people["著者"] && wanted("a" + w.num)).sort((a, b) => a.num - b.num);
  let done = 0;
  return pool(picked, async w => {
    await cached(`aozora/${w.num}.zip`, w.zip);
    if (++done % 250 === 0) console.log(`Aozora : ${done} / ${picked.length}`);
    return { id: "a" + w.num, src: "aozora", title: w.title, author: w.people["著者"].join("、"), translator: (w.people["翻訳者"] || []).join("、") || undefined, year: w.year || undefined, url: w.url, full: w.full || undefined,
      text: () => aozoraText(w) };   // lu au moment de la découpe : des milliers de livres ne tiennent pas en mémoire
  });
}

async function aozoraText(w) {
  const raw = new TextDecoder("shift_jis").decode(unzip(await cached(`aozora/${w.num}.zip`, w.zip), ".txt")).replace(/\r/g, "");
  const parts = raw.split(/\n-{20,}\n/);   // en-tête, légende des notations, texte
  const text = (parts.length > 2 ? parts.slice(2).join("\n") : raw.split("\n").slice(3).join("\n")).split(/\n底本：/)[0]
    .replace(/※［＃[^］]*］/g, "〓").replace(/［＃[^］]*］/g, "");
  return text.length > MAX_CHARS || text.length < 400 || (text.match(/〓/g) || []).length > 5 + text.length / 5000 ? null : text;
}

async function storybooks() {
  const home = (await cached("storybooks/index.html", STORYBOOKS)).toString("utf8");
  const level = {};
  for (const n of [1, 2, 3, 4, 5]) {
    const html = (await cached(`storybooks/level${n}.html`, STORYBOOKS + `stories/ja/level${n}/`)).toString("utf8");
    for (const m of html.matchAll(/stories\/ja\/(\d{4})/g)) level[m[1]] = n;
  }
  const ids = [...new Set([...home.matchAll(/stories\/ja\/(\d{4})/g)].map(m => m[1]).concat(Object.keys(level)))].sort();
  return pool(ids.filter(id => wanted("s" + id)), async id => {
    const url = STORYBOOKS + `stories/ja/${id}/`, html = (await cached(`storybooks/${id}.html`, url)).toString("utf8");
    const license = (html.match(/creativecommons\.org\/licenses\/([\w-]+)\/([\d.]+)/) || []);
    if (license[1] !== "by") return null;   // on ajoute des furigana : il faut le droit de modifier
    const credit = name => unescapeHtml((html.match(new RegExp(`colophon-heading">${name}:</span>([^\\n]*?)</h5>`)) || [])[1] || "");
    const text = [...html.matchAll(/level\d-txt def"><h3>([\s\S]*?)<\/h3>/g)].map(m => unescapeHtml(m[1].replace(/<br\s*\/?>/g, "\n")).replace(/\s*\n\s*/g, "\n")).join("\n");
    const title = unescapeHtml((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "").split(/ [-–|] /).find(t => !/Storybooks|日本の絵本/.test(t));
    return text && { id: "s" + id, src: "storybooks", title, author: credit("作者"), translator: credit("翻訳者") || credit("翻訳") || undefined,
      level: level[id], license: "CC BY " + license[2], url, text };
  });
}

async function wikipedia() {
  const list = JSON.parse(await cached("wikipedia/featured.json", WIKIPEDIA + "list=categorymembers&cmnamespace=0&cmlimit=500&cmtitle=" + encodeURIComponent("Category:秀逸な記事")));
  return pool(list.query.categorymembers.filter(p => wanted("w" + p.pageid)), async ({ pageid, title }) => {
    const page = JSON.parse(await cached(`wikipedia/${pageid}.json`, WIKIPEDIA + "prop=extracts&explaintext=1&pageids=" + pageid)).query.pages[pageid];
    const text = page.extract.split(/\n== (?:脚注|参考文献|関連項目|外部リンク|注釈|出典)/)[0].replace(/^=+ *(.*?) *=+$/gm, "$1");
    return { id: "w" + pageid, src: "wikipedia", title, author: "", url: "https://ja.wikipedia.org/?curid=" + pageid, text, maxUnits: WIKI_UNITS };
  }, 1);   // Wikipédia limite le débit : une requête à la fois
}

// ---------- Découpe en mots ----------

const KANJI = /[一-龯々〆]/;
const NUMBERS = /^[〇一二三四五六七八九十百千万億]+$/;
const hira = s => s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));

// Furigana du livre (《》, ｜ pour le début) → texte nu et [début, fin, lecture].
function readRuby(line) {
  let text = "", mark = -1;
  const ruby = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "｜") { mark = text.length; continue; }
    if (line[i] !== "《") { text += line[i]; continue; }
    const end = line.indexOf("》", i);
    if (end < 0) break;
    let start = mark;
    if (start < 0) { const before = ruby.length ? ruby.at(-1)[1] : 0; start = text.length; while (start > before && /[一-龯々〆ヶ〓]/.test(text[start - 1])) start--; }
    if (start < text.length) ruby.push([start, text.length, hira(line.slice(i + 1, end))]);
    mark = -1;
    i = end;
  }
  return { text, ruby };
}

// Lecture de la forme du dictionnaire : 歩い・あるい → 歩く・あるく.
function dictionaryReading(surface, reading, lemma) {
  if (lemma === "来る") return "くる";
  let s = surface, r = reading, i = 0;
  while (s && !KANJI.test(s.at(-1)) && hira(s.at(-1)) === r.at(-1)) { s = s.slice(0, -1); r = r.slice(0, -1); }
  while (i < s.length && s[i] === lemma[i]) i++;
  return s && i === s.length ? r + hira(lemma.slice(i)) : reading;
}

// Mot tel qu'on le cherche dans le dictionnaire, si kuromoji en donne un qui n'y est pas : 歩ける → 歩く, お年 → 年.
const POTENTIAL = { え: "う", け: "く", げ: "ぐ", せ: "す", て: "つ", ね: "ぬ", べ: "ぶ", め: "む", れ: "る" };
function dictionaryWord(lemma, reading, lookup) {
  if (lookup(lemma, reading)) return [lemma, reading];
  const options = [];
  if (/^お./.test(lemma) && reading[0] === "お") options.push([lemma.slice(1), reading.slice(1)]);
  if (/[えけげせてねべめれ]る$/.test(lemma) && lemma.slice(-2) === reading.slice(-2)) options.push([lemma, reading].map(x => x.slice(0, -2) + POTENTIAL[x.at(-2)]));
  return options.find(([w, r]) => lookup(w, r)) || [lemma, reading];
}

function wordTable() {
  const words = [], ids = new Map();
  return { words, id(lemma, reading) {
    const key = lemma + "|" + reading;
    if (!ids.has(key)) { ids.set(key, words.length); words.push([lemma, reading]); }
    return ids.get(key);
  } };
}

// Une ligne → texte avec {écrit|lecture|n°}.
function markLine(line, tokenizer, table, lookup) {
  const { text, ruby } = readRuby(line.replace(/[{}|]/g, ""));
  let at = 0;
  const tokens = [];
  for (const t of tokenizer.tokenize(text)) {
    const token = { s: t.surface_form, r: hira(t.reading || ""), lemma: t.basic_form && t.basic_form !== "*" ? t.basic_form : t.surface_form, name: t.pos_detail_1 === "固有名詞", from: at, to: at + t.surface_form.length };
    at = token.to;
    // Un furigana à cheval sur deux mots : le livre les lit comme un seul.
    const last = tokens.at(-1);
    if (last && ruby.some(([a, b]) => a < last.to && b > token.from)) {
      Object.assign(last, { lemma: last.s + token.lemma, s: last.s + token.s, r: last.r && token.r ? last.r + token.r : "", to: token.to, name: last.name && token.name });
    } else tokens.push(token);
  }
  return tokens.map(t => {
    if (!KANJI.test(t.s) || NUMBERS.test(t.s)) return t.s;
    let own = "", i = t.from;   // lecture d'après le livre, si ses furigana couvrent tous les kanji
    while (i < t.to) {
      const r = ruby.find(([a]) => a === i);
      if (r && r[1] <= t.to) { own += r[2]; i = r[1]; } else { own += text[i]; i++; }
    }
    const reading = KANJI.test(own) ? t.r : hira(own);
    if (!reading || KANJI.test(reading)) return t.s;
    return `{${t.s}|${reading}|${t.name ? "" : table.id(...dictionaryWord(t.lemma, dictionaryReading(t.s, reading, t.lemma), lookup))}}`;
  }).join("");
}

// Morceaux d'environ UNIT caractères, coupés entre deux phrases, jamais au milieu d'un dialogue.
function splitUnits(text, mark) {
  const units = [];
  let marked = "", size = 0, open = 0;
  for (const line of text.replace(/\u3000/g, "").split("\n").map(l => l.trim())) {
    if (!line) continue;
    for (const sentence of line.split(/(?<=[。！？](?![」』）！？]))/)) {
      marked += mark(sentence);
      size += sentence.replace(/《[^》]*》/g, "").length;
      open = Math.max(0, open + (sentence.match(/[「『（]/g) || []).length - (sentence.match(/[」』）]/g) || []).length);
      if (size >= UNIT * 1.3 && (!open || size > UNIT * 3)) { units.push(marked); marked = ""; size = 0; }
    }
    if (size >= UNIT) { units.push(marked); marked = ""; size = 0; } else if (marked) marked += "\n";
    open = 0;
  }
  if (marked.trim()) { if (size < UNIT / 2 && units.length) units[units.length - 1] += "\n" + marked.trim(); else units.push(marked.trim()); }
  return units;
}

// ---------- Sens (JMdict) ----------

function readJmdict(xml) {
  const entities = Object.fromEntries([...xml.matchAll(/<!ENTITY (\S+) "([^"]*)">/g)].map(m => [m[1], m[2]]));
  const plain = s => s.replace(/&(\S+?);/g, (m, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e] || entities[e] || m));
  const senses = new Map();
  for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const all = tag => [...entry.matchAll(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, "g"))].map(m => m[1]);
    const first = (entry.match(/<sense>([\s\S]*?)<\/sense>/) || [])[1] || "";
    const gloss = [...first.matchAll(/<gloss[^>]*>([^<]*)<\/gloss>/g)].slice(0, 3).map(m => plain(m[1])).join(", ");
    const common = /<(?:ke|re)_pri>/.test(entry);
    for (const k of all("keb")) for (const key of [k, ...all("reb").map(r => k + "|" + hira(r))]) {
      const had = senses.get(key);
      if (!had || (common && !had.common)) senses.set(key, { gloss, common });
    }
  }
  return (lemma, reading) => (senses.get(lemma + "|" + reading) || senses.get(lemma) || {}).gloss;
}

// ---------- Niveau JLPT ----------

// Un mot présent dans deux listes garde le niveau le plus facile.
async function jlptLevels() {
  const levels = new Map();
  for (const n of [1, 2, 3, 4, 5]) {
    for (const [words, readings = ""] of (await cached(`jlpt-n${n}.csv`, JLPT(n))).toString("utf8").trim().split(/\r?\n/).slice(1).map(csvRow)) {
      for (const w of words.split(/[;；/・]/).map(x => x.trim().replace(/[〜～~]/g, "")).filter(Boolean)) {
        levels.set(w, n);
        for (const r of readings.split(/[;；/・]/)) levels.set(w + "|" + hira(r.trim().replace(/[〜～~]/g, "")), n);
      }
    }
  }
  return (lemma, reading) => levels.get(lemma + "|" + reading) || levels.get(lemma);
}

function textLevel(levels) {
  const listed = levels.filter(Boolean);
  return listed.length < 5 ? undefined : [5, 4, 3, 2, 1].find(n => listed.filter(l => l >= n).length >= listed.length * LEVEL_SHARE);
}

// ---------- Assemblage ----------

(async () => {
  const kuromoji = require("kuromoji");
  const tokenizer = await new Promise((ok, ko) => kuromoji.builder({ dicPath: path.join(path.dirname(require.resolve("kuromoji/package.json")), "dict") }).build((e, t) => e ? ko(e) : ok(t)));
  const [lookup, levelOf, ...sources] = await Promise.all([
    cached("JMdict_e.gz", JMDICT).then(b => readJmdict(zlib.gunzipSync(b).toString("utf8"))), jlptLevels(), aozora(), storybooks(), wikipedia()]);
  const dir = path.join(OUT, "texts");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const gz = text => zlib.gzipSync(text, { level: 9 });

  const table = wordTable(), lines = [], count = {};
  let bytes = 0;
  for (const { text: source, maxUnits, ...work } of sources.flat()) {
    let text;
    try { text = typeof source === "function" ? await source() : source; } catch (e) { console.warn("Ignoré :", work.id, e.message); }
    if (!text) continue;
    const all = splitUnits(text, s => markLine(s, tokenizer, table, lookup)), units = maxUnits ? all.slice(0, maxUnits) : all;
    const ids = units.map(u => [...u.matchAll(/\{[^|}]*\|[^|}]*\|(\d+)\}/g)].map(m => +m[1]));
    const starts = Array.from({ length: Math.ceil(units.length / BLOCK) }, (_, i) => i * BLOCK);
    const every = Math.max(1, starts.length / MAX_BLOCKS);
    const blocks = starts.filter((_, i) => Math.floor(i / every) !== Math.floor((i - 1) / every)).map(s => [s, ...ids.slice(s, s + BLOCK)]);
    lines.push(JSON.stringify({ ...work, n: units.length, cut: units.length < all.length || undefined, jlpt: textLevel(ids.flat().map(i => levelOf(...table.words[i]))), blocks }));
    // Numéros propres à ce fichier : l'appli n'a pas besoin de la liste de tous les mots.
    const own = [...new Set(ids.flat())], local = new Map(own.map((id, i) => [id, i]));
    const json = gz(JSON.stringify({
      units: units.map(u => u.replace(/\|(\d+)\}/g, (_, id) => `|${local.get(+id)}}`)),
      words: own.map(id => { const [w, r] = table.words[id]; return [w, r, levelOf(w, r) || 0, lookup(w, r) || ""]; }),
    }));
    bytes += json.length;
    count[work.src] = (count[work.src] || 0) + 1;
    fs.writeFileSync(path.join(dir, work.id + ".json.gz"), json);
    if (lines.length % 250 === 0) console.log("Découpés :", lines.length);
  }
  const index = gz([JSON.stringify(table.words), ...lines].join("\n"));
  fs.writeFileSync(path.join(OUT, "index.ndjson.gz"), index);
  console.log(lines.length + " textes :", count);
  console.log(`${table.words.length} mots différents, ${(bytes / 1e6).toFixed(1)} Mo de textes, index ${(index.length / 1e6).toFixed(1)} Mo (compressés)`);
})();
