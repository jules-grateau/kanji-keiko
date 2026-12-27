// WaniKani : radicaux, moyens mnémotechniques et mots de chaque kanji, avec la clé API de l'utilisateur.
//
// La clé est dans les réglages du compte (settings.wk), donc synchronisée entre les appareils.
// Le contenu WaniKani appartient à Tofugu : il n'est jamais mis dans public/data/. Le navigateur le
// télécharge directement sur api.wanikani.com avec la clé, et le garde dans IndexedDB (marche hors ligne).
// Ensuite, on ne redemande que ce qui a changé (updated_after), au plus toutes les WK_REFRESH ms.
//
// Avec une clé, pour un kanji présent sur WaniKani :
// - les mots : ceux appris sur WaniKani (leçon faite), les mieux maîtrisés en haut ; puis les prochains à
//   apprendre, dans l'ordre des leçons WaniKani. WK_WORDS au plus.
// - « décortiquer » : radicaux WaniKani et moyens mnémotechniques (sens, lecture, indices), à la place
//   des composants KanjiVG et de l'origine Wiktionary.
// Sans clé, ou pour un kanji absent de WaniKani : les données habituelles (JMdict, KanjiVG, Wiktionary).

const WK_API = "https://api.wanikani.com/v2/";
const WK_REFRESH = 10 * 60 * 1000;
const WK_WORDS = 3;
const WK_DB = "kanji-keiko-wk";

// Étapes SRS WaniKani (1 à 9) : [nom, classe CSS].
const WK_STAGE = n => n >= 9 ? ["Brûlé", "burn"] : n >= 8 ? ["Éclairé", "enl"] : n >= 7 ? ["Maître", "master"]
  : n >= 5 ? ["Guru", "guru"] : ["Apprenti", "app"];

// wk = { key, user: { name, level }, subjects: { id: sujet compact }, stages: { id: étape SRS },
//        subjectsAt, assignmentsAt, syncedAt } ; null sans clé ou avant le premier téléchargement.
let wk = null;
let wkKanjiIds = {};   // kanji → id du sujet WaniKani
let wkStatus = { busy: false, error: "", progress: "" };

// ---------- IndexedDB : un seul enregistrement, tout le cache ----------

function wkDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(WK_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("cache");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function wkIdb(mode, value) {
  const db = await wkDb();
  return new Promise((resolve, reject) => {
    const store = db.transaction("cache", mode).objectStore("cache");
    const q = mode === "readonly" ? store.get("data") : value ? store.put(value, "data") : store.delete("data");
    q.onsuccess = () => resolve(q.result || null);
    q.onerror = () => reject(q.error);
  });
}

function wkIndex() {
  wkKanjiIds = {};
  if (!wk) return;
  for (const id in wk.subjects) { const s = wk.subjects[id]; if (s.t === "k" && s.c) wkKanjiIds[s.c] = id; }
}

const wkLoaded = (async () => {
  try { wk = await wkIdb("readonly"); } catch (e) { wk = null; }
  wkIndex();
})();

// ---------- API ----------

class WkAuthError extends Error {}

async function wkGet(url, key) {
  for (;;) {
    const res = await fetch(url, { headers: { Authorization: "Bearer " + key, "Wanikani-Revision": "20170710" } });
    if (res.status === 401) throw new WkAuthError();
    if (res.status === 429) {   // 60 requêtes par minute : on attend la fin de la fenêtre
      const reset = +res.headers.get("RateLimit-Reset") * 1000;
      await new Promise(r => setTimeout(r, Math.min(61000, Math.max(1000, reset - Date.now() + 500))));
      continue;
    }
    if (!res.ok) throw new Error("WaniKani " + res.status);
    return res.json();
  }
}

// Toutes les pages d'une collection ; renvoie la date de mise à jour de la collection.
async function wkGetAll(path, key, onItem, label) {
  let url = WK_API + path, at = null, page = 0;
  while (url) {
    const j = await wkGet(url, key);
    at = at || j.data_updated_at;
    j.data.forEach(onItem);
    url = j.pages && j.pages.next_url;
    page++;
    if (j.total_count > j.data.length) wkSetStatus({ progress: `${label} : ${Math.min(j.total_count, page * j.pages.per_page)} / ${j.total_count}` });
  }
  return at;
}

// Ne garde que ce que l'appli affiche.
function wkCompact(item) {
  const d = item.data, primary = list => (list.find(x => x.primary) || list[0] || {});
  if (item.object === "radical") {
    const svg = (d.character_images || []).find(i => i.content_type === "image/svg+xml" && i.metadata && i.metadata.inline_styles)
      || (d.character_images || []).find(i => i.content_type === "image/svg+xml");
    return { t: "r", c: d.characters, n: primary(d.meanings).meaning, img: d.characters ? null : svg && svg.url };
  }
  if (item.object === "kanji") return {
    t: "k", c: d.characters, lv: d.level, url: d.document_url, r: d.component_subject_ids, v: d.amalgamation_subject_ids,
    rd: d.readings.map(r => r.reading), mm: d.meaning_mnemonic, mh: d.meaning_hint, rm: d.reading_mnemonic, rh: d.reading_hint,
  };
  if (item.object === "vocabulary") return {
    t: "v", c: d.characters, lv: d.level, pos: d.lesson_position, hid: !!d.hidden_at,
    m: d.meanings.filter(m => m.accepted_answer !== false).map(m => m.meaning), rd: primary(d.readings).reading,
  };
  return null;
}

const wkSetStatus = s => { Object.assign(wkStatus, s); if (typeof renderWkPanel === "function") renderWkPanel(); };

// Vérifie une clé : renvoie l'utilisateur WaniKani, ou lève WkAuthError.
async function wkCheckKey(key) {
  const j = await wkGet(WK_API + "user", key);
  return { name: j.data.username, level: j.data.level };
}

let wkBusy = null;
// Met le cache à jour avec la clé des réglages (ou l'efface s'il n'y a plus de clé). `force` : même si récent.
function wkSync(force) {
  if (!wkBusy) wkBusy = wkDoSync(force).finally(() => { wkBusy = null; });
  return wkBusy;
}

async function wkDoSync(force) {
  await wkLoaded;
  const key = settings.wk;
  if (!key) {
    if (wk) { wk = null; wkIndex(); try { await wkIdb("readwrite", null); } catch (e) {} }
    return wkSetStatus({ busy: false, error: "", progress: "" });
  }
  if (wk && wk.key !== key) wk = null;
  if (!force && wk && Date.now() - wk.syncedAt < WK_REFRESH) return;
  if (navigator.onLine === false) return;

  const next = wk || { key, subjects: {}, stages: {}, subjectsAt: null, assignmentsAt: null, syncedAt: 0 };
  wkSetStatus({ busy: true, error: "", progress: "" });
  try {
    next.user = await wkCheckKey(key);
    const after = at => at ? "&updated_after=" + encodeURIComponent(at) : "";
    next.subjectsAt = await wkGetAll("subjects?types=radical,kanji,vocabulary" + after(next.subjectsAt), key, item => {
      const s = wkCompact(item);
      if (s) next.subjects[item.id] = s;
    }, "Sujets") || next.subjectsAt;
    next.assignmentsAt = await wkGetAll("assignments?subject_types=radical,kanji,vocabulary" + after(next.assignmentsAt), key, item => {
      const d = item.data;
      if (d.started_at && d.srs_stage > 0) next.stages[d.subject_id] = d.srs_stage; else delete next.stages[d.subject_id];
    }, "Progression") || next.assignmentsAt;
    next.syncedAt = Date.now();
    if (settings.wk !== key) return;   // clé changée ou oubliée pendant le téléchargement
    wk = next;
    wkIndex();
    try { await wkIdb("readwrite", wk); } catch (e) {}
    wkSetStatus({ busy: false, error: "", progress: "" });
  } catch (e) {
    wkSetStatus({ busy: false, progress: "", error: e instanceof WkAuthError
      ? "WaniKani refuse cette clé (supprimée ou mal copiée ?)."
      : "WaniKani ne répond pas. Nouvel essai plus tard." });
  }
}

// ---------- Ce que montrent les cartes ----------

// Le sujet WaniKani d'un kanji, s'il y a une clé et que le kanji est sur WaniKani.
const wkKanji = char => settings.wk && wk && wk.key === settings.wk && wkKanjiIds[char] ? wk.subjects[wkKanjiIds[char]] : null;

const toHiragana = s => s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));
const isKana = c => /[ぁ-ゖァ-ヺー]/.test(c);
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Lectures possibles du kanji dans un mot : telles quelles, sonorisées (はし → ばし), ou contractées (がく → がっ).
function readingVariants(reads) {
  const out = new Set();
  for (const r of reads) {
    if (!r) continue;
    out.add(r);
    const first = r.charCodeAt(0), rest = r.slice(1);
    if ("かきくけこさしすせそたちつてと".includes(r[0])) out.add(String.fromCharCode(first + 1) + rest);
    if ("はひふへほ".includes(r[0])) { out.add(String.fromCharCode(first + 1) + rest); out.add(String.fromCharCode(first + 2) + rest); }
    if (r.length > 1 && "つくちき".includes(r[r.length - 1])) out.add(r.slice(0, -1) + "っ");
  }
  return [...out].sort((a, b) => b.length - a.length);
}

// Découpe un groupe de kanji et sa lecture pour isoler `char` quand il est au début ou à la fin.
function splitRun(run, read, char, reads) {
  const chars = [...run], i = chars.indexOf(char);
  if (chars.length === 1 || i < 0 || (i > 0 && i < chars.length - 1)) return [[run, read]];
  for (const r of readingVariants(reads)) {
    if (read.length <= r.length) continue;
    if (i === 0 && read.startsWith(r)) return [[char, r], [chars.slice(1).join(""), read.slice(r.length)]];
    if (i > 0 && read.endsWith(r)) return [[chars.slice(0, -1).join(""), read.slice(0, -r.length)], [char, r]];
  }
  return [[run, read]];
}

// Mot WaniKani → morceaux comme dans data/words.js : "kana" ou [kanji, lecture].
// WaniKani donne la lecture du mot entier : on aligne les kana du mot sur sa lecture (休み → やす + み),
// puis on isole la lecture de `char` grâce à ses lectures connues. Sinon, lecture sur tout le mot.
function wkParts(word, reading, char, reads) {
  const runs = [];
  for (const c of word) {
    const kana = isKana(c), last = runs[runs.length - 1];
    if (last && last.kana === kana) last.s += c; else runs.push({ kana, s: c });
  }
  const m = toHiragana(reading).match(new RegExp("^" + runs.map(r => r.kana ? escRe(toHiragana(r.s)) : "(.+?)").join("") + "$"));
  if (!m) return [[word, reading]];
  let g = 1;
  return runs.flatMap(r => r.kana ? [r.s] : splitRun(r.s, m[g++], char, reads));
}

// Mots WaniKani du kanji (null s'il n'y en a pas) : { parts, mean, stage } appris, { parts, mean, lv } à apprendre.
function wkWords(char) {
  const k = wkKanji(char);
  if (!k) return null;
  const vocab = (k.v || []).map(id => ({ id, s: wk.subjects[id] })).filter(x => x.s && x.s.t === "v" && !x.s.hid && x.s.c);
  if (!vocab.length) return null;
  const stage = x => wk.stages[x.id] || 0;
  const order = (a, b) => a.s.lv - b.s.lv || a.s.pos - b.s.pos;
  const learned = vocab.filter(stage).sort((a, b) => stage(b) - stage(a) || order(a, b));
  const toLearn = vocab.filter(x => !stage(x)).sort(order);
  const info = kanjiInfo(char);
  const reads = [...(k.rd || []), ...info.on, ...info.kun.map(r => r.replace(/^-|-$/g, "").split(".")[0])].map(toHiragana);
  return [...learned, ...toLearn].slice(0, WK_WORDS).map(x => ({
    parts: wkParts(x.s.c, x.s.rd || "", char, reads),
    mean: x.s.m.slice(0, 2).join(", ").toLowerCase(),
    stage: stage(x), lv: stage(x) ? 0 : x.s.lv,
  }));
}

// Pastille d'un mot : étape WaniKani si appris, niveau s'il reste à apprendre.
function wkWordTag(w) {
  if (w.stage) {
    const [name, cls] = WK_STAGE(w.stage);
    return `<span class="wk-stage ${cls}" title="${esc(name)} ${w.stage <= 4 ? w.stage : ""} sur WaniKani">● ${esc(name)}</span>`;
  }
  return w.lv ? `<span class="wk-todo" title="Pas encore appris sur WaniKani">à apprendre · niv. ${w.lv}</span>` : "";
}

// Texte WaniKani : balises <radical>, <kanji>, <vocabulary>, <reading>, <ja>, <meaning> → couleurs ; le reste échappé.
function wkMarkup(text) {
  return esc(text || "")
    .replace(/&lt;(radical|kanji|vocabulary|reading|ja|meaning)&gt;([\s\S]*?)&lt;\/\1&gt;/g, (_, t, s) => `<span class="wk-${t}">${s}</span>`)
    .replace(/&lt;\/?[a-z]+&gt;/g, "")
    .replace(/\r?\n/g, "<br>");
}

// Bloc « origine » version WaniKani : radicaux, puis moyens mnémotechniques. false si pas de WaniKani pour ce kanji.
function wkRenderStory(char) {
  const k = wkKanji(char);
  if (!k) return false;
  const rads = (k.r || []).map(id => wk.subjects[id]).filter(Boolean);
  $("comps").innerHTML = rads.map(r => `<div class="comp"><b class="wk-radical">${r.c ? esc(r.c)
    : r.img ? `<img class="wk-rad-img" src="${esc(r.img)}" alt="${esc(r.n)}">` : "?"}</b><span>${esc(r.n)}</span></div>`)
    .join('<span class="plus">+</span>');
  setHidden("comps", !rads.length);

  const st = wk.stages[wkKanjiIds[char]];
  const learned = st ? WK_STAGE(st)[0] : "pas encore appris";
  const hint = h => h ? `<details class="wk-hint"><summary>Indice</summary><p>${wkMarkup(h)}</p></details>` : "";
  $("origin").innerHTML = `<p class="origin-head">WaniKani · niveau ${k.lv} · ${esc(learned)}`
    + `<span class="origin-src"><a href="${esc(k.url)}" target="_blank" rel="noopener noreferrer">WaniKani ↗</a></span></p>`
    + `<p class="wk-label">Sens</p><p class="origin-text">${wkMarkup(k.mm)}</p>${hint(k.mh)}`
    + `<p class="wk-label">Lecture</p><p class="origin-text">${wkMarkup(k.rm)}</p>${hint(k.rh)}`;
  return true;
}

// ---------- Réglages : section « WaniKani » ----------

const wkLearnedWords = () => wk ? Object.keys(wk.stages).filter(id => wk.subjects[id] && wk.subjects[id].t === "v").length : 0;

function renderWkPanel() {
  if (!$("wkPanel")) return;
  const has = !!settings.wk;
  setHidden("wkForm", has);
  setHidden("wkConnected", !has);
  let text = "";
  if (has && wk && wk.key === settings.wk) {
    const time = new Date(wk.syncedAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    text = `Connecté : <b>${esc(wk.user.name)}</b>, niveau ${wk.user.level} · ${wkLearnedWords().toLocaleString("fr-FR")} mots appris · à jour à ${time}.`;
  } else if (has) text = "Clé enregistrée, données pas encore téléchargées.";
  if (wkStatus.busy) text = "Téléchargement depuis WaniKani…" + (wkStatus.progress ? " " + esc(wkStatus.progress) : "");
  $("wkState").innerHTML = text;
  $("wkError").textContent = wkStatus.error;
  setHidden("wkError", !wkStatus.error);
  $("wkRefresh").disabled = wkStatus.busy;
}

async function wkConnect() {
  const key = $("wkKey").value.trim();
  if (!key) return;
  $("wkConnect").disabled = true;
  try {
    await wkCheckKey(key);
    $("wkKey").value = "";
    changeSettings(s => { s.wk = key; });
    wkSync(true);
  } catch (e) {
    wkSetStatus({ error: e instanceof WkAuthError ? "WaniKani refuse cette clé : vérifie-la." : "WaniKani ne répond pas. Réessaie." });
  }
  $("wkConnect").disabled = false;
  renderWkPanel();
}

function wkForget() {
  if (!confirm("Oublier la clé WaniKani sur tous tes appareils ? Les cartes reprendront les données habituelles.")) return;
  changeSettings(s => { s.wk = ""; });
  wkSync();
  renderWkPanel();
}

function initWanikani() {
  $("wkConnect").onclick = wkConnect;
  $("wkKey").onkeydown = e => { if (e.key === "Enter") wkConnect(); };
  $("wkRefresh").onclick = () => wkSync(true);
  $("wkForget").onclick = wkForget;
  wkLoaded.then(() => { renderWkPanel(); wkSync(); });
}
