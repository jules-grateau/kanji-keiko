// Mots connus et choix d'un extrait : les mêmes règles sur le serveur (src/texts.js) et, hors ligne, dans la page (js/reading.js).
// Rien ici ne touche à la page ni aux données : seulement des calculs.

const READ_MARKED = 10;        // étape d'un mot connu seulement parce que marqué à la main (WaniKani : 1 à 9)
const READ_MIN_WORDS = 8;      // un extrait avec moins de mots en kanji ne dit pas grand-chose
const kanjiIn = word => [...word].filter(c => /[一-龯々]/.test(c));

// Ce que l'élève connaît : { vocab: [[mot, lecture, étape], …], kanji: [[kanji, [lectures], étape], …], marks: { mot: 1 | 0 } }
// (marks : « Je connais ce mot » / « Je ne le connais pas », gagne sur WaniKani). Lectures en hiragana.
// Renvoie (mot, lecture) → étape, ou 0 si pas connu.
function wordChecker({ vocab, kanji, marks }) {
  const byText = new Map(), byReading = new Map(), kanjiReads = new Map(), marked = new Map(Object.entries(marks));
  for (const [c, reads, stage] of kanji) kanjiReads.set(c, [reads, stage]);
  for (const [word, reading, stage] of vocab) {
    for (const [w, r] of new Map([[word, reading], [word.replace(/する$/, ""), reading.replace(/する$/, "")]])) {
      byText.set(w, [r, stage]);
      if (!byReading.has(r)) byReading.set(r, []);
      byReading.get(r).push([kanjiIn(w), stage]);
    }
  }
  const within = (a, b) => a.length && a.every(c => b.includes(c));
  const known = (word, reading) => {
    const exact = byText.get(word) || [];
    if (exact[0] === reading) return exact[1];
    // Autre écriture du même mot : même lecture, et des kanji en moins ou en plus (見あげる / 見上げる), pas d'autres (機会 / 機械).
    const own = kanjiIn(word), variant = (byReading.get(reading) || []).find(([list]) => within(own, list) || within(list, own));
    if (variant) return variant[1];
    // Un seul kanji : autre lecture d'un mot connu (家 : いえ, うち), ou kanji connu seul, avec une de ses lectures.
    const [, char, kana] = word.match(/^([一-龯])([ぁ-ゖ]*)$/) || [];
    const [reads, stage] = kanjiReads.get(char) || [[]];
    return char && (!kana || exact[1]) && reading.endsWith(kana) && reads.includes(reading.slice(0, reading.length - kana.length)) ? exact[1] || stage : 0;
  };
  return (word, reading) => {
    if (marked.get(word) === 0) return 0;
    return known(word, reading) || (/^[おご御]./.test(word) && known(word.slice(1), reading.slice(1)))   // お話 → 話
      || (marked.get(word) ? READ_MARKED : 0);
  };
}

// Part de mots connus, de 0 à 1. lists : listes de n° de mots ; stages : n° → étape.
function knownShare(lists, stages) {
  let known = 0, total = 0;
  for (const ids of lists) { total += ids.length; for (const i of ids) if (stages[i]) known++; }
  return total ? known / total : 0;
}

// Extraits d'un texte : blocks = [[premier morceau, [n° de mots], …], …]. skip(morceau) : déjà lu ou déjà proposé.
function passagesOf(work, blocks, stages, len, skip) {
  const out = [];
  for (const [start, ...units] of blocks) {
    const size = Math.min(len, units.length);
    for (let i = 0; i + size <= units.length; i += size) {
      const lists = units.slice(i, i + size), from = start + i;
      if (lists.reduce((n, ids) => n + ids.length, 0) < READ_MIN_WORDS) continue;
      if (lists.some((_, j) => skip(from + j))) continue;
      out.push({ work, from, to: from + size, share: knownShare(lists, stages) });
    }
  }
  return out;
}

// Un extrait au hasard au-dessus du seuil : d'abord le texte, puis le passage, pour que les longs livres ne prennent
// pas toute la place. Aucun : le plus proche du seuil (below). lists : les extraits de chaque texte.
function choosePassage(lists, min) {
  const good = [], any = list => list[Math.floor(Math.random() * list.length)];
  let best = null;
  for (const passages of lists) {
    const ok = passages.filter(p => p.share * 100 >= min);
    if (ok.length) good.push(ok);
    for (const p of passages) if (!best || p.share > best.share) best = p;
  }
  return good.length ? any(any(good)) : best && { ...best, below: true };
}

// Lu : { "a628": [1|0, date] } texte fini, { "a628:3": [1|0, date] } morceau lu.
const isReadUnit = (reads, id, unit) => !!((reads[id] && reads[id][0]) || (reads[id + ":" + unit] && reads[id + ":" + unit][0]));

if (typeof module !== "undefined") module.exports = { wordChecker, knownShare, passagesOf, choosePassage, isReadUnit };
