#!/usr/bin/env node
// Construit public/data/kanji.js, public/data/origins.js et public/data/words.js à partir de sources publiques et documentées.
// Chaque colonne indique sa source et sa licence (en tête du fichier généré, et dans public/js/sources.js).
//
//   node scripts/build-data.js
//
// Node 22+, aucune dépendance. Les fichiers sources sont téléchargés une fois dans un dossier de cache
// (dossier temporaire du système), puis réutilisés. Supprime ce dossier pour tout retélécharger.
//
// public/data/strokes.js (tracés KanjiVG) n'est pas reconstruit ici : il sert seulement d'entrée,
// pour le nombre de traits (un tracé = un trait, ce qui garantit que le nombre affiché colle au dessin).

const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "public/data/kanji.js");
const OUT_ORIGINS = path.join(ROOT, "public/data/origins.js");
const OUT_WORDS = path.join(ROOT, "public/data/words.js");
const ORIGINS_FR = path.join(__dirname, "origins-fr.json");   // origines rédigées en français, à la main
const STROKES = path.join(ROOT, "public/data/strokes.js");
const CACHE = path.join(os.tmpdir(), "kanji-keiko-sources");

// ---------- Sources ----------

const SRC = {
  // KANJIDIC (sens, lectures) + listes JLPT de Jonathan Waller + niveau WaniKani, assemblés par kanji-data.
  kanjiData: "https://raw.githubusercontent.com/davidluzgouveia/kanji-data/master/kanji.json",
  // KanjiVG : chaque kanji découpé en éléments emboîtés (働 = 亻 + 動, 動 = 重 + 力…). Version figée.
  kanjivg: "https://github.com/KanjiVG/kanjivg/releases/download/r20260714/kanjivg-20260714.xml.gz",
  // Wiktionary (anglais) : section « Glyph origin » de chaque kanji, via l'API (par lots de 50 pages).
  wiktionaryApi: "https://en.wiktionary.org/w/api.php",
  // Kanjium : composant phonétique de chaque kanji, lectures des composants, kanji d'aspect proche.
  kanjiumDict: "https://raw.githubusercontent.com/mifunetoshiro/kanjium/master/data/source_files/kanjidict.txt",
  kanjiumPhonetics: "https://raw.githubusercontent.com/mifunetoshiro/kanjium/master/data/source_files/phonetics.txt",
  kanjiumLookalikes: "https://raw.githubusercontent.com/mifunetoshiro/kanjium/master/data/source_files/lookalikes.txt",
  // Lars Yencken (2010) : 10 kanji les plus proches de chaque jōyō, par distance d'édition des traits.
  yencken: "https://lars.yencken.org/datasets/kanji-confusion/jyouyou__strokeEditDistance.csv",
  // Unicode : noms officiels des radicaux, et correspondance radical → idéogramme.
  unicodeData: "https://www.unicode.org/Public/UCD/latest/ucd/UnicodeData.txt",
  unicodeEquiv: "https://www.unicode.org/Public/UCD/latest/ucd/EquivalentUnifiedIdeograph.txt",
  // JMdict (EDRDG) : mots, lectures, sens anglais, et marques de fréquence (nfXX, ichi1, news1…).
  jmdict: "http://ftp.edrdg.org/pub/Nihongo/JMdict_e.gz",
  // JmdictFurigana (Doublevil) : découpe des lectures de JMdict kanji par kanji (夏休み = なつ|やす|み). Version figée.
  jmdictFurigana: "https://github.com/Doublevil/JmdictFurigana/releases/download/2.3.1%2B2026-11-25/JmdictFurigana.json.tar.gz",
  // Listes de vocabulaire JLPT (Jonathan Waller), mises en CSV par open-anki-jlpt-decks. Version figée.
  jlptVocab: n => `https://raw.githubusercontent.com/jamsinclair/open-anki-jlpt-decks/1ad66734417aca9dbcca6b2d5ee440cb13ab3ba0/src/n${n}.csv`,
};

const MAX_MEANINGS = 3;        // sens gardés par kanji
const MAX_READINGS = 4;        // lectures on et kun gardées
const MAX_SIMILAR = 3;         // kanji « à ne pas confondre »
const YENCKEN_MIN_SCORE = 0.7; // en dessous, les rapprochements calculés sont trop lointains
const MAX_FAMILY = 8;          // kanji de la même famille phonétique
const MAX_WORDS = 3;           // mots courants par kanji
const MAX_GLOSSES = 2;         // sens anglais gardés par mot

async function fetchCached(name, url) {
  fs.mkdirSync(CACHE, { recursive: true });
  const file = path.join(CACHE, name);
  if (!fs.existsSync(file)) {
    process.stdout.write(`Téléchargement de ${url}\n`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} : HTTP ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return fs.readFileSync(file);
}

const text = buf => buf.toString("utf8");
const toHiragana = s => s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));
const readJsConst = (file, name) => (0, eval)("(" + fs.readFileSync(file, "utf8").replace(new RegExp(`^[\\s\\S]*?const ${name} =`), "").replace(/;\s*$/, "") + ")");

// Pages Wiktionary de tous les kanji, par lots de 50, en cache dans un seul fichier.
// L'API limite le débit : on attend entre deux lots, et plus longtemps si elle refuse.
async function fetchWiktionary(chars) {
  fs.mkdirSync(CACHE, { recursive: true });
  const file = path.join(CACHE, "wiktionary.json");
  const pages = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const todo = chars.filter(k => !(k in pages));
  if (todo.length) process.stdout.write(`Wiktionary : ${todo.length} pages à télécharger\n`);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < todo.length; i += 50) {
    const url = SRC.wiktionaryApi + "?action=query&format=json&formatversion=2&prop=revisions&rvprop=content&rvslots=main&titles="
      + encodeURIComponent(todo.slice(i, i + 50).join("|"));
    for (let wait = 5000; ; wait *= 2) {
      const res = await fetch(url, { headers: { "User-Agent": "kanji-keiko-build/1.0" } });
      const body = await res.text();
      const json = res.ok && body.startsWith("{") ? JSON.parse(body) : null;
      if (json && json.query) {
        for (const p of json.query.pages) pages[p.title] = (p.revisions && p.revisions[0].slots.main.content) || "";
        break;
      }
      if (wait > 120000) throw new Error("Wiktionary refuse les requêtes : réessaie plus tard");
      await sleep(wait);
    }
    fs.writeFileSync(file, JSON.stringify(pages));
    await sleep(3000);
  }
  return pages;
}

// Origine lue automatiquement : seulement les idéophonogrammes simples ({{Han compound|…|ls=psc}} en premier),
// dont le type et les rôles des éléments suffisent. Le reste demande un texte écrit à la main (origins-fr.json).
function autoOrigin(page) {
  const m = (page || "").match(/===+\s*Glyph origin\s*===+\n([\s\S]*?)(?=\n=)/);
  if (!m) return null;
  const first = m[1].match(/\{\{(Han compound|liushu|Han simp)\|([^{}]*)\}\}/);
  if (!first || first[1] !== "Han compound") return null;
  const args = first[2].split("|"), pos = [], named = {};
  for (const a of args) { const e = a.indexOf("="); if (e > 0) named[a.slice(0, e).trim()] = a.slice(e + 1).trim(); else pos.push(a.trim()); }
  if (named.ls !== "psc" || pos.length < 2) return null;
  const p = pos.map((c, i) => [c, named["c" + (i + 1)] || ""]);
  if (!p.some(x => x[1] === "s") || !p.some(x => x[1] === "p")) return null;
  return { t: "psc", p };
}

// Archive .tar.gz qui ne contient qu'un fichier JSON : en-têtes tar de 512 octets, taille en octal.
function untarJson(buf) {
  const tar = zlib.gunzipSync(buf);
  for (let o = 0; o + 512 <= tar.length;) {
    const name = tar.toString("utf8", o, o + 100).replace(/\0[\s\S]*$/, "");
    const size = parseInt(tar.toString("ascii", o + 124, o + 136).replace(/\0[\s\S]*$/, "").trim() || "0", 8);
    if (name.endsWith(".json")) return JSON.parse(tar.toString("utf8", o + 512, o + 512 + size).replace(/^﻿/, ""));
    o += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("Pas de fichier JSON dans l'archive");
}

// ---------- Mots courants de chaque kanji ----------
// Candidats : toutes les écritures en kanji de JMdict (sauf formes rares ou irrégulières), avec la lecture
// la plus courante, découpée kanji par kanji par JmdictFurigana. Score (plus petit = mieux) :
// - mot des listes JLPT : (5 - niveau) × 6 (N5 = 0, N1 = 24) ; sinon 30 + bande de fréquence JMdict / 2 ;
// - pénalités : autre kanji hors liste, kanji d'un niveau plus difficile, lecture qui couvre plusieurs kanji
//   (今日 = きょう), mot long, mot d'habitude écrit en kana.
// On garde les MAX_WORDS meilleurs, en préférant des lectures différentes du kanji (休み, 休暇).
function buildWords(jmdictXml, furigana, jlptCsv, level) {
  const furOf = new Map(furigana.map(f => [f.text + "|" + f.reading, f.furigana]));
  const jlpt = new Map();
  jlptCsv.forEach((csv, i) => csv.split("\n").slice(1).forEach(line => {
    const [ex, rd] = line.split(",");
    if (ex && rd) jlpt.set(ex + "|" + rd, 5 - i);
  }));
  const rank = pri => { const nf = pri.find(p => /^nf\d+/.test(p)); return nf ? +nf.slice(2) : pri.length ? 30 : 99; };
  const norm = rt => rt.normalize("NFD").replace(/[゙゚]/g, "").replace(/っ$/, "");   // ひと = びと, がっ = がく

  const byKanji = {};
  for (const m of jmdictXml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const sense = e.match(/<sense>([\s\S]*?)<\/sense>/);
    if (!sense) continue;
    const glosses = [...sense[1].matchAll(/<gloss[^>]*>([^<]+)/g)].map(g => g[1]).slice(0, MAX_GLOSSES);
    const usuallyKana = /<misc>&uk;/.test(sense[1]);
    const rebs = [...e.matchAll(/<r_ele>([\s\S]*?)<\/r_ele>/g)].map(x => ({
      text: x[1].match(/<reb>([^<]+)/)[1], restr: [...x[1].matchAll(/<re_restr>([^<]+)/g)].map(y => y[1]),
      ok: !/<re_nokanji/.test(x[1]) && !/<re_inf>&(ik|ok|rk|sk);/.test(x[1]), pri: /<re_pri>/.test(x[1]) }));
    for (const x of e.matchAll(/<k_ele>([\s\S]*?)<\/k_ele>/g)) {
      if (/<ke_inf>&(iK|ik|oK|rK|sK);/.test(x[1])) continue;
      const text = x[1].match(/<keb>([^<]+)/)[1];
      const pri = [...x[1].matchAll(/<ke_pri>([^<]+)/g)].map(y => y[1]);
      const rs = rebs.filter(r => r.ok && (!r.restr.length || r.restr.includes(text)));
      const inJlpt = rs.filter(r => jlpt.has(text + "|" + r.text));
      const chars = [...text];
      const unknown = chars.some(c => level[c] === undefined && /\p{sc=Han}/u.test(c));
      for (const r of inJlpt.length ? inJlpt : [rs.find(r => r.pri) || rs[0]].filter(Boolean)) {
        const segs = furOf.get(text + "|" + r.text);
        if (!segs) continue;
        const jl = jlpt.get(text + "|" + r.text);
        for (const c of new Set(chars)) {
          if (level[c] === undefined) continue;
          const seg = segs.find(s => s.rt && [...s.ruby].includes(c));
          if (!seg) continue;
          const harder = chars.filter(y => level[y] < level[c]).length;
          const score = (jl ? (5 - jl) * 6 : 30 + rank(pri) / 2) + chars.length * 0.5 + (usuallyKana ? 20 : 0)
            + (unknown ? 40 : 0) + harder * 8 + ([...seg.ruby].length > 1 ? 15 : 0) + Math.max(0, chars.length - 3) * 6;
          (byKanji[c] = byKanji[c] || []).push({ text, rt: seg.rt, segs, score, glosses });
        }
      }
    }
  }

  const words = {};
  for (const [c, all] of Object.entries(byKanji)) {
    all.sort((a, b) => a.score - b.score);
    const out = [];
    while (out.length < MAX_WORDS) {
      let best = null, bestScore = Infinity;
      for (const w of all) {
        if (out.some(o => o.text === w.text)) continue;
        const s = w.score + (out.some(o => norm(o.rt) === norm(w.rt)) ? 12 : 0);
        if (s < bestScore) { bestScore = s; best = w; }
      }
      if (!best) break;
      out.push(best);
    }
    // Un mot = [morceaux, sens] ; morceau = "kana" ou [kanji, lecture].
    words[c] = out.map(w => [w.segs.map(s => s.rt ? [s.ruby, s.rt] : s.ruby), w.glosses.join(", ")]);
  }
  return words;
}

async function main() {
  const kanjiData = JSON.parse(text(await fetchCached("kanji.json", SRC.kanjiData)));
  const strokes = readJsConst(STROKES, "STROKES");

  // ---------- Liste des kanji : tous ceux qui ont un niveau JLPT, N5 d'abord, puis par nombre de traits ----------
  const chars = Object.keys(kanjiData)
    .filter(k => kanjiData[k].jlpt_new)
    .sort((a, b) => kanjiData[b].jlpt_new - kanjiData[a].jlpt_new || kanjiData[a].strokes - kanjiData[b].strokes);
  const missingStrokes = chars.filter(k => !strokes[k]);
  if (missingStrokes.length) throw new Error("Pas de tracé KanjiVG pour : " + missingStrokes.join(" "));
  const inList = new Set(chars);

  // ---------- KanjiVG : arbre des éléments de chaque kanji ----------
  const kvgXml = zlib.gunzipSync(await fetchCached("kanjivg.xml.gz", SRC.kanjivg)).toString("utf8");

  // ---------- Unicode : noms des radicaux, et forme « idéogramme » équivalente ----------
  const uniName = {};
  for (const line of text(await fetchCached("UnicodeData.txt", SRC.unicodeData)).split("\n")) {
    const [cp, name] = line.split(";");
    if (/RADICAL/.test(name || "")) uniName[parseInt(cp, 16)] = name;
  }
  const radicalOf = {};    // idéogramme unifié → radical
  for (const line of text(await fetchCached("EquivalentUnifiedIdeograph.txt", SRC.unicodeEquiv)).split("\n")) {
    const m = line.match(/^([0-9A-F]{4,5})(?:\.\.([0-9A-F]{4,5}))?\s*;\s*([0-9A-F]{4,5})/);
    if (!m) continue;
    const to = parseInt(m[3], 16);
    for (let cp = parseInt(m[1], 16); cp <= parseInt(m[2] || m[1], 16); cp++) {
      if (!(to in radicalOf) || /KANGXI/.test(uniName[cp] || "")) radicalOf[to] = cp;
    }
  }
  // "CJK RADICAL WATER ONE" → "water", "KANGXI RADICAL PERSON" → "person"
  const radicalName = cp => (uniName[cp] || "")
    .replace(/^(CJK|KANGXI) RADICAL /, "").replace(/ (ONE|TWO|THREE|FOUR)$/, "").replace(/^(C-|J-)?SIMPLIFIED /, "").toLowerCase();

  // Radical : un caractère des blocs « radicaux » d'Unicode, ou un idéogramme qui en est l'équivalent.
  const radicalCp = c => { const cp = c.codePointAt(0); return cp >= 0x2E80 && cp <= 0x2FDF ? cp : radicalOf[cp]; };
  const isRadical = c => radicalCp(c) !== undefined;

  // Nom d'un composant qui n'est pas dans la liste : le nom officiel du radical dans Unicode si c'en est un
  // (« step » pour 彳), sinon le premier sens KANJIDIC. Sinon pas de nom (on n'en invente pas).
  const componentNames = {};
  function component(c) {
    if (!inList.has(c) && !componentNames[c]) {
      const cp = radicalCp(c), kd = kanjiData[c];
      const meaning = kd && kd.meanings && kd.meanings.find(m => !/radical/i.test(m));
      if (cp !== undefined && radicalName(cp)) componentNames[c] = radicalName(cp);
      else if (meaning) componentNames[c] = meaning.toLowerCase();
    }
    return c;
  }

  // Arbre KanjiVG d'un kanji : groupes <g> (élément, forme d'origine, morceau) et nombre de traits de chacun.
  const kvgAttr = (s, a) => (s.match(new RegExp(a + '="([^"]*)"')) || [])[1];
  function kvgTree(k) {
    const id = k.codePointAt(0).toString(16).padStart(5, "0");
    const i = kvgXml.indexOf(`<kanji id="kvg:kanji_${id}">`);
    if (i < 0) return null;
    const block = kvgXml.slice(i, kvgXml.indexOf("</kanji>", i));
    const root = { children: [], strokes: 0 }, stack = [root];
    for (const m of block.matchAll(/<g\b([^>]*)>|<\/g>|<path\b/g)) {
      if (m[0] === "</g>") { stack.pop(); continue; }
      if (m[0] === "<path") { stack.forEach(n => n.strokes++); continue; }
      const n = { strokes: 0, el: kvgAttr(m[1], "kvg:element"), orig: kvgAttr(m[1], "kvg:original"), part: kvgAttr(m[1], "kvg:part"), children: [] };
      stack[stack.length - 1].children.push(n);
      stack.push(n);
    }
    return root.children[0];
  }

  // Découpe en kanji qu'on connaît : 働 → 人 動, 議 → 言 義, 曜 → 日 羽 隹.
  // - Une forme réduite est montrée sous son kanji quand il est dans la liste (亻 → 人, 氵 → 水).
  // - On descend dans un élément tant que ce n'est ni un kanji de la liste ni un radical (翟 → 羽 隹),
  //   et seulement si ses sous-éléments couvrent tous ses traits.
  // - Un élément coupé en morceaux (kvg:part) ne compte qu'une fois.
  // - Si KanjiVG ne couvre pas tous les traits du kanji, ne le découpe pas, ou seulement en traits isolés
  //   (三 = 一 一 一, 九 = 丿 乙) : [k] (pas de découpe).
  function decompose(k) {
    const t = kvgTree(k);
    if (!t || !t.children.length) return [k];
    const named = c => c.orig && inList.has(c.orig) ? c.orig : c.el;
    const covered = node => node.children.reduce((n, c) => n + c.strokes, 0) === node.strokes
      && node.children.every(c => named(c) || covered(c));
    if (!covered(t)) return [k];
    const out = [], split = new Set();
    const walk = node => node.children.forEach(c => {
      const name = named(c);
      if (!name || name === k) return walk(c);
      if (c.part) { if (split.has(name)) return; split.add(name); }
      if (inList.has(name) || isRadical(name) || !c.children.length || !covered(c)) out.push({ name, strokes: c.strokes });
      else walk(c);
    });
    walk(t);
    return out.some(x => x.strokes > 1) ? out.map(x => x.name) : [k];
  }

  // ---------- Wiktionary : origine du caractère ----------
  const wikt = await fetchWiktionary(chars);
  const originsFr = JSON.parse(fs.readFileSync(ORIGINS_FR, "utf8"));
  const origins = {};
  const originStats = { written: 0, auto: 0, none: 0 };
  for (const k of chars) {
    const o = originsFr[k] || autoOrigin(wikt[k]);
    if (!o) { originStats.none++; continue; }
    originsFr[k] ? originStats.written++ : originStats.auto++;
    (o.p || []).forEach(([c]) => component(c));
    if (o.f) component(o.f);
    origins[k] = o;
  }

  // ---------- Kanjium : phonétique et kanji d'aspect proche ----------
  const phoneticOf = {};
  for (const line of text(await fetchCached("kanjidict.txt", SRC.kanjiumDict)).split("\n")) {
    const c = line.split("\t");
    if (c[0] && c[3] && c[3].trim()) phoneticOf[c[0]] = c[3].trim();
  }
  const phoneticReading = {};
  for (const line of text(await fetchCached("phonetics.txt", SRC.kanjiumPhonetics)).split("\n")) {
    const c = line.split("\t");
    if (c[0] && c[1]) phoneticReading[c[0]] = toHiragana(c[1].trim());
  }
  const lookalikes = {};
  for (const line of text(await fetchCached("lookalikes.txt", SRC.kanjiumLookalikes)).split("\n")) {
    const [k, list] = line.split("\t");
    if (k && list) lookalikes[k.trim()] = list.trim().split(",").map(s => s.trim());
  }

  // ---------- Yencken : kanji proches par le tracé ----------
  const yencken = {};
  for (const line of text(await fetchCached("yencken.csv", SRC.yencken)).trim().split("\n")) {
    const c = line.trim().split(/\s+/);
    yencken[c[0]] = [];
    for (let i = 1; i < c.length; i += 2) yencken[c[0]].push({ k: c[i], score: +c[i + 1] });
  }

  // Kanji à ne pas confondre : la liste faite à la main de Kanjium si elle existe,
  // sinon les plus proches selon Yencken (score ≥ seuil). Seulement des kanji de la liste.
  function similar(k) {
    const human = (lookalikes[k] || []).filter(x => x !== k && inList.has(x));
    if (human.length) return { list: human.slice(0, MAX_SIMILAR), src: "kanjium" };
    const computed = (yencken[k] || []).filter(x => x.score >= YENCKEN_MIN_SCORE && x.k !== k && inList.has(x.k)).map(x => x.k);
    return { list: computed.slice(0, MAX_SIMILAR), src: computed.length ? "yencken" : "" };
  }

  // Familles phonétiques : kanji de la liste qui partagent le même composant phonétique.
  const byPhonetic = {};
  for (const k of chars) if (phoneticOf[k]) (byPhonetic[phoneticOf[k]] = byPhonetic[phoneticOf[k]] || []).push(k);

  // ---------- Assemblage ----------
  const stats = { similarKanjium: 0, similarYencken: 0, phonetic: 0, family: 0 };
  const rows = chars.map(k => {
    const d = kanjiData[k];
    const comps = decompose(k).map(component);
    const p = phoneticOf[k];
    const phonetic = p ? p + "|" + (phoneticReading[p] || "") : "";
    const family = p ? (byPhonetic[p] || []).filter(x => x !== k).slice(0, MAX_FAMILY).join("") : "";
    const sim = similar(k);
    if (sim.src === "kanjium") stats.similarKanjium++;
    if (sim.src === "yencken") stats.similarYencken++;
    if (phonetic) stats.phonetic++;
    if (family) stats.family++;
    return [
      k,
      d.jlpt_new,
      strokes[k].length,
      d.meanings.filter(m => !/radical/i.test(m)).slice(0, MAX_MEANINGS),
      (d.readings_on || []).slice(0, MAX_READINGS),
      (d.readings_kun || []).slice(0, MAX_READINGS),
      comps,
      d.wk_level || 0,
      phonetic,
      family,
      sim.list.join(""),
    ];
  });

  const header = `// FICHIER GÉNÉRÉ par scripts/build-data.js — ne pas modifier à la main, relancer le script.
//
// Liste des kanji (JLPT N5 → N1, puis par nombre de traits). Une ligne par kanji :
// [kanji, niveauJLPT (5..1), nbTraits, sens[], lecturesOn[], lecturesKun[],
//  composants[], niveauWaniKani, phonétique, famille, similaires]
//
// Sources et licences, colonne par colonne (détail dans public/js/sources.js) :
// - niveauJLPT    : listes JLPT de Jonathan Waller (tanos.co.uk), via kanji-data (David Gouveia, MIT).
// - nbTraits      : nombre de tracés KanjiVG (Ulrich Apel, CC BY-SA 3.0) dans public/data/strokes.js.
// - sens, lectures: KANJIDIC (EDRDG, CC BY-SA 4.0), via kanji-data. ${MAX_MEANINGS} sens et ${MAX_READINGS} lectures au plus.
// - composants    : découpe KanjiVG (Ulrich Apel, CC BY-SA 3.0) jusqu'aux kanji de la liste ou aux radicaux
//                   (亻 montré 人, 氵 montré 水 : forme d'origine donnée par KanjiVG). [kanji] = pas de découpe.
// - niveauWaniKani: WaniKani via kanji-data ; 0 = absent. Sert seulement à savoir si le lien WaniKani existe.
// - phonétique    : « composant|lecture », Kanjium (CC BY-SA 4.0), fichiers kanjidict.txt et phonetics.txt.
// - famille       : kanji de la liste qui partagent le même composant phonétique (calculé depuis Kanjium).
// - similaires    : kanji à ne pas confondre. Kanjium lookalikes.txt (liste faite à la main, CC BY-SA 4.0) ;
//                   à défaut, Lars Yencken (2010), « Orthographic support for passing the reading hurdle
//                   in Japanese », thèse, Univ. de Melbourne — distance d'édition des traits (CC BY 3.0),
//                   score ≥ ${YENCKEN_MIN_SCORE}, ${MAX_SIMILAR} au plus.
// COMPONENT_NAMES : noms des composants (et des éléments des origines) qui ne sont pas dans la liste : nom officiel du radical dans Unicode
//                   (UnicodeData.txt), sinon premier sens KANJIDIC (via kanji-data).
`;
  const out = header + "const KANJI = [\n" + rows.map(r => "  " + JSON.stringify(r)).join(",\n") + "\n];\n\n"
    + "const COMPONENT_NAMES = " + JSON.stringify(componentNames, null, 0).replace(/,"/g, ',\n  "').replace(/^\{/, "{\n  ").replace(/\}$/, "\n}") + ";\n";
  fs.writeFileSync(OUT, out);

  fs.writeFileSync(OUT_ORIGINS, `// FICHIER GÉNÉRÉ par scripts/build-data.js — ne pas modifier à la main : modifier scripts/origins-fr.json.
//
// Origine de chaque kanji, d'après la section « Glyph origin » du Wiktionary anglais (CC BY-SA 4.0).
// kanji → { t: type, f: forme ancienne, p: [[élément, rôle]], x: explication en français }
// - t : p pictogramme, i symbole, ic idéogramme composé, psc idéophonogramme, ? origine incertaine.
// - rôle (psc) : s donne le sens, p donne le son.
// - x : traduction / résumé en français, écrit à la main dans scripts/origins-fr.json. Sans x, seulement
//   ce que le script lit tout seul dans Wiktionary (type et éléments d'un idéophonogramme).
const ORIGINS = {
` + Object.entries(origins).map(([k, o]) => "  " + JSON.stringify(k) + ": " + JSON.stringify(o)).join(",\n") + "\n};\n");

  // ---------- Mots courants ----------
  const level = Object.fromEntries(chars.map(k => [k, kanjiData[k].jlpt_new]));
  const words = buildWords(
    zlib.gunzipSync(await fetchCached("JMdict_e.gz", SRC.jmdict)).toString("utf8"),
    untarJson(await fetchCached("JmdictFurigana.json.tar.gz", SRC.jmdictFurigana)),
    await Promise.all([5, 4, 3, 2, 1].map(async n => text(await fetchCached(`jlpt-n${n}.csv`, SRC.jlptVocab(n))))),
    level);
  fs.writeFileSync(OUT_WORDS, `// FICHIER GÉNÉRÉ par scripts/build-data.js — ne pas modifier à la main, relancer le script.
//
// Mots courants de chaque kanji (${MAX_WORDS} au plus) : kanji → [[morceaux, sens], …]
// morceau = "kana" ou [kanji, lecture] (furigana au-dessus de ces kanji).
// - Mots, lectures, sens anglais (${MAX_GLOSSES} au plus, 1er sens) et fréquence : JMdict (EDRDG, CC BY-SA 4.0).
// - Découpe des furigana kanji par kanji : JmdictFurigana (Doublevil, CC BY-SA 4.0).
// - Priorité aux mots des listes de vocabulaire JLPT de Jonathan Waller (CC BY), via open-anki-jlpt-decks (MIT).
const WORDS = {
` + chars.filter(k => words[k]).map(k => "  " + JSON.stringify(k) + ": " + JSON.stringify(words[k])).join(",\n") + "\n};\n");

  const noName = new Set();
  rows.forEach(r => r[6].forEach(c => { if (!inList.has(c) && !componentNames[c]) noName.add(c); }));
  console.log(`${rows.length} kanji écrits dans ${path.relative(ROOT, OUT)}`);
  console.log(`similaires : ${stats.similarKanjium} (Kanjium) + ${stats.similarYencken} (Yencken) | phonétique : ${stats.phonetic} | famille : ${stats.family}`);
  console.log(`origines : ${originStats.written} écrites en français + ${originStats.auto} automatiques, ${originStats.none} sans (${path.relative(ROOT, OUT_ORIGINS)})`);
  console.log(`mots courants : ${chars.filter(k => words[k]).length} kanji (${path.relative(ROOT, OUT_WORDS)})`);
  console.log(`noms de composants : ${Object.keys(componentNames).length} | composants sans nom : ${noName.size} ${[...noName].join(" ")}`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
