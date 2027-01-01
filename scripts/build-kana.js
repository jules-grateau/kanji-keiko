#!/usr/bin/env node
// Construit public/data/kana.js : tracés des hiragana et katakana, dans l'ordre d'écriture, depuis KanjiVG.
//   node scripts/build-kana.js
//
// Les sons combinés (きゃ) n'existent pas dans KanjiVG : ils sont composés ici à partir du kana (réduit, à gauche)
// et du petit ゃ / ゅ / ょ (à droite), pour tenir dans un seul carré.
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

// Même version figée et même cache que scripts/build-data.js.
const KANJIVG = "https://github.com/KanjiVG/kanjivg/releases/download/r20260714/kanjivg-20260714.xml.gz";
const CACHE = path.join(os.tmpdir(), "kanji-keiko-sources");
const OUT = path.join(__dirname, "..", "public/data/kana.js");

const SINGLE = [..."あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん"
  + "がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽ"
  + "ぁぃぅぇぉっゃゅょ"];
const OTHER = [..."ー々"];   // pour écrire des mots entiers (js/write-words.js)
const COMBINED = [..."きしちにひみりぎじびぴ"].flatMap(k => [..."ゃゅょ"].map(y => k + y));
const toKatakana = s => s.replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 96));

async function kanjivg() {
  const file = path.join(CACHE, "kanjivg.xml.gz");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(CACHE, { recursive: true });
    const res = await fetch(KANJIVG);
    if (!res.ok) throw new Error(`${KANJIVG} : HTTP ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return zlib.gunzipSync(fs.readFileSync(file)).toString("utf8");
}

const round = n => String(Math.round(n * 10) / 10);

// Réécrit un chemin SVG, réduit (`scale`) puis déplacé (dx, dy). Les commandes en minuscule sont relatives :
// elles sont réduites, mais pas déplacées. Seules M, L, C, S (et minuscules) servent dans KanjiVG.
function transform(d, scale = 1, dx = 0, dy = 0) {
  return [...d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)].map(([, cmd, args], i) => {
    if (!/[MLCSmlcs]/.test(cmd) || (i === 0 && cmd !== "M")) throw new Error("Chemin SVG inattendu : " + d);
    const absolute = cmd === cmd.toUpperCase();
    const nums = args.match(/-?(?:\d+\.?\d*|\.\d+)/g).map((v, j) => round(v * scale + (absolute ? (j % 2 ? dy : dx) : 0)));
    return cmd + nums.join(",").replace(/,-/g, "-");
  }).join("");
}

(async () => {
  const xml = await kanjivg();
  const paths = char => {
    const id = char.codePointAt(0).toString(16).padStart(5, "0");
    const i = xml.indexOf(`<kanji id="kvg:kanji_${id}">`);
    if (i < 0) throw new Error("Pas de tracé KanjiVG pour : " + char);
    return [...xml.slice(i, xml.indexOf("</kanji>", i)).matchAll(/<path [^>]*?\bd="([^"]+)"/g)].map(m => m[1]);
  };
  const strokes = {};
  for (const kana of [SINGLE, SINGLE.map(toKatakana), OTHER].flat()) strokes[kana] = paths(kana).map(d => transform(d));
  for (const kana of [COMBINED, COMBINED.map(toKatakana)].flat())
    strokes[kana] = [...paths(kana[0]).map(d => transform(d, .66, -7, 18)), ...paths(kana[1]).map(d => transform(d, .68, 43, 21))];

  fs.writeFileSync(OUT, `// Tracés SVG des hiragana et katakana, dans l'ordre d'écriture (KanjiVG, Ulrich Apel, CC BY-SA 3.0, viewBox 109×109).
// Généré par scripts/build-kana.js. Sons combinés (きゃ) : composés à partir des deux kana.
// kana → liste de chemins SVG, un par trait. S'ajoute aux tracés des kanji (data/strokes.js).
Object.assign(STROKES, {
${Object.entries(strokes).map(([k, p]) => `  ${JSON.stringify(k)}: ${JSON.stringify(p)},`).join("\n")}
});
`);
  console.log(`${Object.keys(strokes).length} kana écrits dans ${path.relative(process.cwd(), OUT)}`);
})();
