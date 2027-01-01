// Lire : de vrais textes, choisis pour contenir surtout des mots que tu connais (écran #readScreen).
//
// Le serveur cherche l'extrait ou la liste d'après tes mots connus, et donne le texte qu'on ouvre (src/texts.js ;
// textes construits par scripts/build-texts.js). Rien n'est généré. Les textes ouverts, et ceux pris avec « Préparer du
// hors ligne », restent sur l'appareil : sans réseau, on cherche parmi eux, avec les mêmes règles (js/known-words.js).
//
// Mot connu : leçon faite sur WaniKani (dès Apprentice : lire sert aussi à revoir ce qu'on apprend), ou marqué
// « Je connais ce mot ». Seuls les mots écrits avec des kanji comptent dans le pourcentage ; les noms propres ont
// toujours leur furigana et ne comptent pas.

// Synchronisé avec le compte ; { clé: [valeur, date] }, pour une clé le changement le plus récent gagne (src/store.js).
const KEY_KNOWN_WORDS = "kanji-known-words-v1";
const KEY_READ_DONE = "kanji-read-done-v1";
const KEY_BOOKMARKS = "kanji-bookmarks-v1";
let knownWords = load(KEY_KNOWN_WORDS, {});   // mot → 1 connu | 0 pas connu (gagne sur WaniKani)
let readDone = load(KEY_READ_DONE, {});       // « a628 » texte fini, « a628:3 » morceau lu → 1 | 0 (annulé)
let bookmarks = load(KEY_BOOKMARKS, {});      // texte → morceau où reprendre, 0 = aucun

function saveReading() {
  save(KEY_KNOWN_WORDS, knownWords);
  save(KEY_READ_DONE, readDone);
  save(KEY_BOOKMARKS, bookmarks);
}
function mergeReading({ words, reads, marks }) {
  for (const [mine, theirs] of [[knownWords, words], [readDone, reads], [bookmarks, marks]]) {
    for (const k in theirs || {}) if (!mine[k] || theirs[k][1] > mine[k][1]) mine[k] = theirs[k];
  }
  saveReading();
}
function clearReading() {
  knownWords = {};
  readDone = {};
  bookmarks = {};
  saveReading();
}

const READ_LEVEL_SHARE = 0.9;  // niveau d'un texte : celui où 90 % des mots classés sont de ce niveau ou plus faciles
const READ_BOOK_UNITS = 4;     // morceaux (≈ 230 caractères) par page du livre
const READ_PACK = 30;          // textes pris par « Préparer du hors ligne »
const READ_KEEP = 200;         // textes gardés sur l'appareil, les derniers ouverts
const READ_LENGTHS = { 1: "Court", 2: "Moyen", 4: "Long" };
const READ_SOURCES = { "": "Tout", aozora: "Livres", storybooks: "Contes", wikipedia: "Wikipédia" };
const KEY_READ_PREFS = "kanji-reading-prefs-v1";
const readPrefs = Object.assign({ min: 85, len: 1, src: "", level: "", done: "", bars: true }, load(KEY_READ_PREFS, {}));

const readSeen = new Set();    // extraits déjà proposés depuis l'ouverture de la page : « a628:3 »
let readView = null;           // texte ouvert : { work, data, from, to, book, note }
let readStage = [];            // mots du texte ouvert : n° → étape WaniKani (1 à 9), READ_MARKED, ou 0 si pas connu
let readTicket = 0;            // un téléchargement fini trop tard (on est parti ailleurs) est ignoré

// ---------- Mots connus ----------

// Ce que l'élève connaît, au format de wordChecker (js/known-words.js).
function myKnownWords() {
  const vocab = [], kanji = [];
  if (settings.wk && wk && wk.key === settings.wk) {
    for (const id in wk.stages) {   // seulement les items dont la leçon est faite
      const s = wk.subjects[id], stage = wk.stages[id];
      if (s && s.t === "k") kanji.push([s.c, s.rd.map(toHiragana), stage]);
      if (s && s.t === "v" && s.rd) vocab.push([s.c.replace(/〜/g, ""), toHiragana(s.rd).replace(/〜/g, ""), stage]);
    }
  }
  return { vocab, kanji, marks: Object.fromEntries(Object.entries(knownWords).map(([w, [n]]) => [w, n])) };
}
const countKnown = known => known.vocab.length + Object.values(known.marks).filter(Boolean).length;

// Identifie ces mots pour le serveur, qui ne les redemande que s'ils ont changé.
function knownKey(known) {
  let h = 5381;
  for (const c of JSON.stringify(known)) h = (h * 33 + c.codePointAt(0)) >>> 0;
  return h.toString(36) + "-" + known.vocab.length;
}

function refreshReadStage() {
  const check = wordChecker(myKnownWords());
  readStage = readView.data.words.map(([w, r]) => check(w, r));
}

const sharePercent = share => Math.floor(share * 100) + " %";   // arrondi vers le bas : jamais mieux que la réalité
const markedWords = text => [...text.matchAll(/\{[^|}]*\|[^|}]*\|(\d+)\}/g)].map(m => +m[1]);

// ---------- Niveau : JLPT et étapes WaniKani ----------

// Niveau JLPT d'après les mots classés (même règle que scripts/build-texts.js) ; rien s'il y en a trop peu.
function jlptLevel(ids) {
  const listed = ids.map(i => readView.data.words[i][2]).filter(Boolean);
  return listed.length < 5 ? null : [5, 4, 3, 2, 1].find(n => listed.filter(l => l >= n).length >= listed.length * READ_LEVEL_SHARE);
}

const levelTag = n => n ? `<span class="jlpt-tag">N${n}</span>` : "";

// Barre : parts = [[nom, nombre, teinte de 1 (claire) à 5 (foncée) | "none" | "mark"]].
function shareBar(title, kind, parts) {
  const total = parts.reduce((sum, p) => sum + p[1], 0), shown = parts.filter(p => p[1]);
  const percent = n => n / total < 0.01 ? "< 1 %" : Math.round(n / total * 100) + " %";
  return `<div class="share ${kind}"><p>${title}</p>
    <div class="share-bar" aria-hidden="true">${shown.map(([name, n, tint]) => `<i class="t-${tint}" style="flex-grow:${n}" title="${name} : ${percent(n)}"></i>`).join("")}</div>
    <div class="share-legend">${shown.map(([name, n, tint]) => `<span><i class="t-${tint}"></i>${name} <b>${percent(n)}</b></span>`).join("")}</div></div>`;
}

function levelHtml(ids, where) {
  if (!ids.length) return "";
  const level = jlptLevel(ids), count = test => ids.filter(test).length;
  const jlpt = [5, 4, 3, 2, 1].map(n => ["N" + n, count(i => readView.data.words[i][2] === n), 6 - n]);
  const stages = [["Apprenti", 1, 4], ["Guru", 5, 6], ["Maître", 7, 7], ["Éclairé", 8, 8], ["Brûlé", 9, 9]]
    .map(([name, from, to], i) => [name, count(x => readStage[x] >= from && readStage[x] <= to), i + 1]);
  return `<details class="read-level" id="readLevel"${readPrefs.bars ? " open" : ""}>
    <summary>${level ? `<span class="jlpt-tag">≈ N${level}</span> ${where} : 90 % des mots classés sont ${level === 5 ? "N5" : `N${level} ou plus faciles`}` : `Niveau des mots, ${where.toLowerCase()}`}</summary>
    ${shareBar("Niveau JLPT des mots", "jlpt", [...jlpt, ["Hors liste", count(i => !readView.data.words[i][2]), "none"]])}
    ${shareBar("Tes mots sur WaniKani", "stages", [...stages, ["Marqué par toi", count(i => readStage[i] === READ_MARKED), "mark"], ["Pas appris", count(i => !readStage[i]), "none"]])}
  </details>`;
}

// ---------- Recherche : par le serveur, ou parmi les textes de l'appareil ----------

const READ_CACHE = "kanji-keiko";   // le même que sw.js, qui sert ces copies sans réseau
const KEY_OFFLINE = "kanji-offline-texts-v1";
let offlineTexts = load(KEY_OFFLINE, {});   // { id: { work, t } } : textes gardés sur cet appareil
const textUrl = id => `data/texts/${id}.json`;
const readCache = async () => "caches" in window ? caches.open(READ_CACHE) : null;

class ReadOffline extends Error {}   // serveur injoignable

async function askTexts(action, params) {
  const known = myKnownWords(), key = knownKey(known);
  const ask = async withKnown => {
    try {
      return await fetchTimeout("api/texts", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, key, ...params, ...(withKnown ? { known } : {}) }) });
    } catch (e) { throw new ReadOffline(); }
  };
  let res = await ask(false);
  if (res.status === 409) res = await ask(true);
  if (res.status === 503) throw new Error("Le serveur prépare les textes. Réessaie dans une minute.");
  if (!res.ok) throw new Error("Le serveur n’a pas pu chercher. Réessaie dans un instant.");
  return res.json();
}

async function keepText(work, res) {
  const cache = await readCache();
  if (!cache) return;
  await cache.put(textUrl(work.id), res);
  const { share, ...info } = work;
  offlineTexts[work.id] = { work: info, t: Date.now() };
  for (const id of Object.keys(offlineTexts).sort((a, b) => offlineTexts[b].t - offlineTexts[a].t).slice(READ_KEEP)) {
    delete offlineTexts[id];
    await cache.delete(textUrl(id));
  }
  save(KEY_OFFLINE, offlineTexts);
}

// Les textes de l'appareil, avec ce qu'il faut pour y chercher : [{ work, blocks, stages, share }].
async function offlineWorks() {
  const cache = await readCache(), check = wordChecker(myKnownWords()), out = [];
  for (const id in cache ? offlineTexts : {}) {
    const res = await cache.match(textUrl(id));
    if (!res) continue;
    const { units, words } = await res.json(), stages = words.map(([w, r]) => check(w, r)), ids = units.map(markedWords), blocks = [];
    for (let i = 0; i < ids.length; i += 4) blocks.push([i, ...ids.slice(i, i + 4)]);
    out.push({ work: offlineTexts[id].work, blocks, stages, share: knownShare(ids, stages) });
  }
  return out;
}

async function findPassage() {
  const ticket = ++readTicket, { min, len, src } = readPrefs;
  const search = async () => {
    try { return { found: (await askTexts("pick", { min, len, src, seen: [...readSeen].slice(-500) })).found }; } catch (e) {
      if (!(e instanceof ReadOffline)) throw e;
      const lists = (await offlineWorks()).filter(w => !src || w.work.src === src).map(w => passagesOf(w.work, w.blocks, w.stages, len,
        unit => readSeen.has(w.work.id + ":" + unit) || isReadUnit(readDone, w.work.id, unit)));
      return { found: choosePassage(lists, min), offline: true };
    }
  };
  try {
    let { found, offline } = await search();
    if ((!found || found.below) && readSeen.size) { readSeen.clear(); ({ found, offline } = await search()); }   // tout a été proposé : on recommence
    if (ticket !== readTicket) return;
    if (!found) return showToast(offline ? "Pas de réseau, et aucun extrait pas encore lu sur cet appareil." : "Aucun extrait pas encore lu. Change de longueur ou de sorte de texte.");
    for (let u = found.from; u < found.to; u++) readSeen.add(found.work.id + ":" + u);
    await openText(found.work, { from: found.from, to: found.to, note: [offline && "Hors ligne : extrait choisi parmi les textes de cet appareil.",
      found.below && `Aucun extrait à ${min} % pas encore lu : voici le plus proche.`].filter(Boolean).join(" ") });
  } catch (e) { if (ticket === readTicket) showToast(e.message); }
}

async function prepareOffline() {
  const button = $("readPack");
  button.disabled = true;
  try {
    const { works } = await askTexts("pack", { min: readPrefs.min, count: READ_PACK, have: Object.keys(offlineTexts) });
    let done = 0;
    for (const work of works) {
      const res = await fetch(textUrl(work.id));
      if (res.ok) { await keepText(work, res); done++; }
      if ($("readPack")) $("readPack").textContent = `${done} / ${works.length}…`;
    }
    showToast(works.length ? `${done} textes de plus sur cet appareil.` : "Tu as déjà tous les textes courts pas encore lus.");
  } catch (e) { showToast(e instanceof ReadOffline || e instanceof TypeError ? "Il faut du réseau pour préparer des textes." : e.message); }
  if ($("readPack")) renderOfflineNote();
}

function renderOfflineNote() {
  const n = Object.keys(offlineTexts).length;
  $("readPackNote").textContent = n ? `${n} texte${n > 1 ? "s" : ""} sur cet appareil, à lire sans réseau.` : "Pour lire dans le métro ou l’avion.";
  $("readPack").textContent = `Prendre ${READ_PACK} textes`;
  $("readPack").disabled = false;
}

// ---------- Écran ----------

function readPage(title, html) {
  $("readTitle").textContent = title;
  $("readBody").innerHTML = html;
  hideReadWord();
}

async function openReading() {
  showScreen("readScreen");
  window.scrollTo(0, 0);
  await wkLoaded;
  showReadHome();
}

const workBy = w => [w.author, w.translator && `trad. ${w.translator}`, w.year].filter(Boolean).join(" · ");

function showReadHome() {
  readView = null;
  readTicket++;
  const count = countKnown(myKnownWords());
  const options = (name, list) => list.map(([v, label]) =>
    `<button class="kana-pick" data-${name}="${v}" aria-pressed="${String(readPrefs[name]) === String(v)}"><b>${label}</b></button>`).join("");
  readPage("Lire", `
    <div class="panel">
      <p class="set-label">Mots que tu connais dans le texte</p>
      <div class="kana-picks read-four" role="group" aria-label="Part de mots connus">${options("min", [80, 85, 90, 95].map(n => [n, n + " %"]))}</div>
      <p class="set-label">Longueur</p>
      <div class="kana-picks three" role="group" aria-label="Longueur">${options("len", Object.entries(READ_LENGTHS))}</div>
      <p class="set-label">Quoi ?</p>
      <div class="kana-picks read-four" role="group" aria-label="Sorte de texte">${options("src", Object.entries(READ_SOURCES))}</div>
      ${count ? `<p class="note">${count} mots connus ou en cours : ceux de tes leçons WaniKani (dès Apprentice), et ceux que tu marques en lisant.</p>`
        : `<p class="note"><b>Aucun mot connu pour l’instant.</b> ${settings.wk ? "Fais des leçons de vocabulaire sur WaniKani" : "Ajoute ta clé WaniKani dans les Réglages"}, ou ouvre un livre ci-dessous et touche les mots que tu connais.</p>`}
      <div class="nextrow"><button class="primary" id="readFind"${count ? "" : " disabled"}>Trouver un texte</button></div>
    </div>
    <div class="panel hide" id="readStarted"></div>
    <div class="panel"><h3>Hors ligne</h3><div class="row"><span class="note" id="readPackNote"></span><button class="ghost" id="readPack"></button></div></div>
    <div class="panel"><h3>Tous les textes</h3>
      <input type="text" id="readSearch" placeholder="Titre ou auteur (en japonais)" aria-label="Chercher un titre ou un auteur" autocomplete="off">
      <p class="set-label">Niveau</p>
      <div class="kana-picks read-five" role="group" aria-label="Niveau JLPT">${options("level", [["", "Tous"], [4, "N5-N4"], [3, "N3"], [2, "N2"], [1, "N1"]])}</div>
      <div class="kana-picks three" role="group" aria-label="Lus ou pas">${options("done", [["", "Tous"], ["no", "Pas lus"], ["yes", "Lus"]])}</div>
      <div id="readList"></div>
    </div>`);
  $("readBody").querySelectorAll(".kana-pick").forEach(b => { b.onclick = () => {
    const [name, v] = Object.entries(b.dataset)[0];
    readPrefs[name] = ["min", "len", "level"].includes(name) && v ? +v : v;
    save(KEY_READ_PREFS, readPrefs);
    b.parentNode.querySelectorAll(".kana-pick").forEach(x => x.setAttribute("aria-pressed", x === b));
    if (["src", "level", "done"].includes(name)) renderReadList();
  }; });
  $("readFind").onclick = findPassage;
  $("readPack").onclick = prepareOffline;
  let typing = null;
  $("readSearch").oninput = () => { clearTimeout(typing); typing = setTimeout(() => { if ($("readSearch")) renderReadList(); }, 250); };
  renderOfflineNote();
  renderReadList();
}

const readMark = id => readDone[id] && readDone[id][0] ? '<span class="read-ok" title="Lu">✓</span> ' : "";
const workRow = (w, right) => `<button class="sim-row read-row" data-work="${w.id}"><span><span class="jp" lang="ja">${readMark(w.id)}${esc(w.title)}</span>`
  + `<small lang="ja">${esc(w.author || READ_SOURCES[w.src])}${w.level ? ` · <span lang="fr">niveau ${w.level} / 5</span>` : ""}</small></span><b>${right}</b></button>`;
function bindWorkRows(root, works) {
  root.querySelectorAll("[data-work]").forEach(b => { b.onclick = () => openBook(works.find(w => w.id === b.dataset.work)); });
}

// Les textes où tu connais le plus de mots d'abord. Sans réseau : ceux de l'appareil.
let readListTicket = 0;
async function renderReadList(shown = []) {
  const ticket = ++readListTicket, { src, level, done } = readPrefs, query = $("readSearch").value;
  const started = Object.keys(bookmarks).filter(id => bookmarks[id][0]).sort((a, b) => bookmarks[b][1] - bookmarks[a][1]).slice(0, 5);
  let found, note = "";
  try { found = await askTexts("list", { src, level, done, query, offset: shown.length, ids: started }); } catch (e) {
    if (!(e instanceof ReadOffline)) note = e.message;
    else {
      const plain = s => String(s || "").normalize("NFKC").replace(/\s/g, "").toLowerCase(), all = (await offlineWorks()).map(w => ({ ...w.work, share: w.share }));
      const list = all.filter(w => (!src || w.src === src) && (!level || Math.min(4, w.jlpt) === level) && plain(w.title + w.author + (w.translator || "")).includes(plain(query))
        && (!done || (done === "yes") === isReadUnit(readDone, w.id, -1))).sort((a, b) => b.share - a.share);
      found = { total: list.length, works: list, started: started.map(id => all.find(w => w.id === id)).filter(Boolean) };
      note = "Pas de réseau : seulement les textes de cet appareil.";
    }
  }
  if (ticket !== readListTicket || !$("readList")) return;
  const works = [...shown, ...(found ? found.works : [])], total = found ? found.total : 0;
  $("readList").innerHTML = (note ? `<p class="note">${note}</p>` : `<p class="note">${total} texte${total > 1 ? "s" : ""}</p>`)
    + works.map(w => workRow(w, levelTag(w.jlpt) + " ≈ " + sharePercent(w.share))).join("")
    + (total > works.length ? `<div class="nextrow"><button class="ghost" id="readMore">Voir plus (${total - works.length})</button></div>` : "");
  bindWorkRows($("readList"), works);
  if ($("readMore")) $("readMore").onclick = () => { $("readMore").disabled = true; renderReadList(works); };
  setHidden("readStarted", !found || !found.started.length);
  if (!found) return;
  $("readStarted").innerHTML = "<h3>Continuer</h3>" + found.started.map(w => workRow(w, `page ${Math.floor(bookmarks[w.id][0] / READ_BOOK_UNITS) + 1} / ${Math.ceil(w.n / READ_BOOK_UNITS)}`)).join("");
  bindWorkRows($("readStarted"), found.started);
}

// ---------- Lecture ----------

async function openText(work, view) {
  const ticket = ++readTicket;
  let data = readView && readView.work.id === work.id ? readView.data : null;
  if (!data) {
    try {
      let res = await fetch(textUrl(work.id)).catch(() => null);
      if (res && res.ok) await keepText(work, res.clone());
      else res = await readCache().then(c => c && c.match(textUrl(work.id)));
      data = await res.json();
    } catch (e) {
      if (ticket === readTicket) showToast(offlineTexts[work.id] ? "Ce texte n’a pas pu être ouvert." : "Ce texte n’a pas pu être chargé. Vérifie ta connexion.");
      return;
    }
    if (ticket !== readTicket || $("readScreen").classList.contains("hide")) return;
  }
  readView = { work, data, ...view };
  refreshReadStage();
  renderText();
  window.scrollTo(0, 0);
}

// Le livre, page par page : au marque-page s'il y en a un.
const openBook = work => turnPage(work, (bookmarks[work.id] || [0])[0]);
function turnPage(work, from) {
  if (((bookmarks[work.id] || [0])[0]) !== from) setReading(bookmarks, work.id, from);
  return openText(work, { from, to: Math.min(work.n, from + READ_BOOK_UNITS), book: true });
}

function setReading(map, key, value) {
  map[key] = [value, Date.now()];
  saveReading();
  persist();
}

// « J'ai lu » : l'extrait affiché, ou tout le texte (à la dernière page du livre). Un second appui annule.
const readKeys = ({ work, from, to, book }) => book || (from === 0 && to >= work.n) ? [work.id] : Array.from({ length: to - from }, (_, i) => work.id + ":" + (from + i));
const isViewRead = view => readKeys(view).every(k => readDone[k] && readDone[k][0]);
function toggleRead() {
  const value = isViewRead(readView) ? 0 : 1;
  for (const k of readKeys(readView)) setReading(readDone, k, value);
  if (value && readView.book) setReading(bookmarks, readView.work.id, 0);
  renderText();
}

// Mot avec son furigana, sans le répéter sur les kana de la fin (食べる : た sur 食).
function rubyHtml(written, reading) {
  let end = "";
  while (written.length > 1 && toHiragana(written.at(-1)) === reading.at(-1)) { end = written.at(-1) + end; written = written.slice(0, -1); reading = reading.slice(0, -1); }
  return `<ruby>${written}<rt>${reading}</rt></ruby>${end}`;
}

const textHtml = text => esc(text).replace(/\{([^|}]*)\|([^|}]*)\|(\d*)\}/g, (_, s, r, id) => {
  const data = `data-s="${s}" data-r="${r}" data-id="${id}"`;
  if (!id) return `<span class="rw" ${data}>${rubyHtml(s, r)}</span>`;
  return readStage[id] ? `<span class="rw" ${data}>${s}</span>` : `<span class="rw new" tabindex="0" role="button" ${data}>${rubyHtml(s, r)}</span>`;
});

function textSource(w) {
  const link = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`;
  if (w.src === "aozora") return `Texte : ${link(w.url, "Aozora Bunko")}, domaine public`;
  if (w.src === "storybooks") return `Texte : ${link(w.url, "Storybooks Japan")}, ${esc(w.license)}, furigana ajoutés`;
  return `Texte : ${link(w.url, "Wikipédia")} (ses contributeurs), CC BY-SA 4.0, furigana ajoutés`;
}

function renderText() {
  const { work, data, from, to, book, note } = readView;
  const units = data.units.slice(from, to), share = knownShare(units.map(markedWords), readStage);
  const pages = Math.ceil(work.n / READ_BOOK_UNITS), page = Math.floor(from / READ_BOOK_UNITS) + 1, last = to >= work.n;
  const place = book ? `Page ${page} / ${pages}` : from === 0 ? "Début du texte" : `Extrait, à ${Math.round(from / work.n * 100)} % du texte`;
  const outside = work.src === "aozora" ? [work.full || work.url, "Le livre sur Aozora"] : work.src === "wikipedia" ? [work.url, "L’article entier"] : [work.url, "Le conte illustré"];
  readPage(units.some(u => markedWords(u).length) ? sharePercent(share) + " connus" : "Lire", `
    ${note ? `<p class="note">${note}</p>` : ""}
    <div class="panel">
      <div class="read-head"><b class="jp" lang="ja">${esc(work.title)}</b>
        <span lang="ja">${esc(workBy(work))}</span><span>${READ_SOURCES[work.src].replace(/s$/, "")} · ${place}</span></div>
      ${book ? levelHtml(data.units.flatMap(markedWords), work.cut ? "Partie reprise ici" : work.src === "aozora" ? "Tout le livre" : "Tout le texte") : levelHtml(units.flatMap(markedWords), "Cet extrait")}
      ${!book && from > 0 ? '<button class="link" id="readBefore">↑ Ce qui précède</button>' : ""}
      <div class="read-text jp" lang="ja">${units.map(u => `<p>${textHtml(u)}</p>`).join("")}</div>
      ${!book && !last ? '<button class="link" id="readAfter">↓ La suite</button>' : ""}
      ${last && work.cut ? '<p class="note">Ici s’arrête la partie reprise dans l’appli. Le reste est sur la page d’origine.</p>' : ""}
    </div>
    <div class="actions">${book
      ? `<button class="ghost" id="readPrev"${from ? "" : " disabled"}>← Page précédente</button><button class="primary" id="readNext"${last ? " disabled" : ""}>Page suivante →</button>`
      : `<button class="ghost" id="readWhole">Lire ${work.src === "aozora" ? "le livre" : "le texte"} en entier</button><button class="primary" id="readOther">Un autre extrait</button>`}</div>
    ${!book || last ? `<div class="nextrow"><button class="ghost read-done" id="readDoneBtn" aria-pressed="${isViewRead(readView)}">${isViewRead(readView) ? "✓ Lu · annuler" : book ? "✓ J’ai fini ce texte" : "✓ J’ai lu"}</button></div>` : ""}
    <p class="nextrow"><a href="${esc(outside[0])}" target="_blank" rel="noopener noreferrer">${outside[1]} ↗</a></p>
    <p class="card-sources">${textSource(work)} · ${sourceLink("kuromoji", "découpe et lectures")} · ${sourceLink("jmdict", "sens")} · ${sourceLink("jlpt", "niveaux JLPT")}</p>`);
  const on = (id, run) => { if ($(id)) $(id).onclick = run; };
  if ($("readLevel")) $("readLevel").ontoggle = () => { readPrefs.bars = $("readLevel").open; save(KEY_READ_PREFS, readPrefs); };
  on("readBefore", () => { readView.from = Math.max(0, from - 1); renderText(); });
  on("readAfter", () => { readView.to = to + 1; renderText(); });
  on("readPrev", () => turnPage(work, Math.max(0, from - READ_BOOK_UNITS)));
  on("readNext", () => turnPage(work, to));
  on("readWhole", () => openBook(work));
  on("readOther", findPassage);
  on("readDoneBtn", toggleRead);
}

// ---------- Mot touché : lecture, sens, connu ou pas ----------

function showReadWord(el) {
  const { s, r, id } = el.dataset, [word, reading, , gloss] = id ? readView.data.words[id] : [s, r], known = id && readStage[id];
  $("readBody").querySelectorAll(".rw.on").forEach(x => x.classList.remove("on"));
  el.classList.add("on");
  $("readWord").innerHTML = `<div><b class="jp" lang="ja">${esc(word)}</b> <span class="jp" lang="ja">${esc(reading)}</span>
      <p>${id ? esc(gloss || "Pas de sens trouvé dans le dictionnaire.") : "Nom propre"}</p></div>
    ${id ? `<button class="ghost" id="readMark">${known ? "Je ne le connais pas" : "Je connais ce mot"}</button>` : ""}
    <button class="link" id="readWordClose" aria-label="Fermer">✕</button>`;
  setHidden("readWord", false);
  $("readWordClose").onclick = hideReadWord;
  if (id) $("readMark").onclick = () => {
    setReading(knownWords, word, known ? 0 : 1);
    refreshReadStage();
    renderText();   // le défilement ne bouge pas : même texte, même place
  };
}

function hideReadWord() {
  setHidden("readWord", true);
  $("readBody").querySelectorAll(".rw.on").forEach(x => x.classList.remove("on"));
}

function initReading() {
  $("openRead").onclick = openReading;
  $("readBack").onclick = () => {
    if (readView) { showReadHome(); window.scrollTo(0, 0); return; }
    readTicket++;
    showScreen("home");
    renderHome();
  };
  $("readBody").addEventListener("click", e => {
    const el = e.target.closest(".rw");
    if (el) showReadWord(el); else if (readView) hideReadWord();
  });
  document.addEventListener("keydown", e => {
    if ($("readScreen").classList.contains("hide")) return;
    if (e.key === "Escape") hideReadWord();
    else if (e.key === "Enter" && e.target.classList.contains("rw")) showReadWord(e.target);
  });
}
