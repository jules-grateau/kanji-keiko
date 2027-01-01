// Révision libre des hiragana et katakana : on lit le son (« ki »), on écrit le kana, on se corrige.
// Pas de SRS : rien n'est enregistré, ni pour les révisions, ni pour l'objectif du jour, ni pour la série.
//
// La séance se fait sur l'écran des kanji (js/session.js) : même zone de dessin, mêmes boutons, mêmes touches.
// Un kana raté revient REDO_GAP cartes plus loin, jusqu'à ce qu'il soit juste.

const KANA_KEY = "kanji-keiko-kana";   // derniers choix, gardés sur cet appareil

// Tableaux en colonnes : « kana romaji » (Hepburn), « - » = case vide.
// Romaji identiques (ji, zu) : la ligne est précisée dans la consigne, voir KANA_HINTS.
const kanaColumns = text => text.trim().split("\n").map(line =>
  line.trim().split(/\s+/).map(cell => cell === "-" ? null : { kana: cell.replace(/[a-z]+$/, ""), romaji: cell.match(/[a-z]*$/)[0] }));
const KANA_TABLES = {
  base: kanaColumns(`
    あa いi うu えe おo
    かka きki くku けke こko
    さsa しshi すsu せse そso
    たta ちchi つtsu てte とto
    なna にni ぬnu ねne のno
    はha ひhi ふfu へhe ほho
    まma みmi むmu めme もmo
    やya - ゆyu - よyo
    らra りri るru れre ろro
    わwa - - - をwo
    んn - - - -`),
  voiced: kanaColumns(`
    がga ぎgi ぐgu げge ごgo
    ざza じji ずzu ぜze ぞzo
    だda ぢji づzu でde どdo
    ばba びbi ぶbu べbe ぼbo
    ぱpa ぴpi ぷpu ぺpe ぽpo`),
  combined: kanaColumns(`
    きゃkya きゅkyu きょkyo
    しゃsha しゅshu しょsho
    ちゃcha ちゅchu ちょcho
    にゃnya にゅnyu にょnyo
    ひゃhya ひゅhyu ひょhyo
    みゃmya みゅmyu みょmyo
    りゃrya りゅryu りょryo
    ぎゃgya ぎゅgyu ぎょgyo
    じゃja じゅju じょjo
    びゃbya びゅbyu びょbyo
    ぴゃpya ぴゅpyu ぴょpyo`),
};
const KANA_HINTS = { じ: "ligne du sa", ず: "ligne du sa", ぢ: "ligne du ta", づ: "ligne du ta" };

// kana (des deux écritures) → { romaji, hint, script, table }
const KANA = {};
for (const script of ["hira", "kata"]) for (const [table, columns] of Object.entries(KANA_TABLES))
  for (const cell of columns.flat()) if (cell)
    KANA[inScript(cell.kana, script)] = { romaji: cell.romaji, hint: KANA_HINTS[cell.kana], script, table };

function inScript(kana, script) { return script === "kata" ? toKatakana(kana) : kana; }

// ---------- Choix de la séance ----------

let kanaChoice = { hira: true, kata: false, voiced: false, combined: false, mode: "table", size: "20", ...load(KANA_KEY, {}) };

// Kana choisis, dans l'ordre du tableau.
const chosenKana = () => Object.keys(KANA).filter(k => {
  const { script, table } = KANA[k];
  return kanaChoice[script] && (table === "base" || kanaChoice[table]);
});

function kanaCount() {
  const all = chosenKana().length;
  return kanaChoice.mode === "random" && kanaChoice.size !== "all" ? Math.min(all, +kanaChoice.size) : all;
}

function renderKanaScreen() {
  const press = (button, on) => button.setAttribute("aria-pressed", String(on));
  document.querySelectorAll("#kana [data-script]").forEach(b => press(b, kanaChoice[b.dataset.script]));
  document.querySelectorAll("#kana [data-mode]").forEach(b => press(b, kanaChoice.mode === b.dataset.mode));
  document.querySelectorAll("#kana [data-size]").forEach(b => press(b, kanaChoice.size === b.dataset.size));
  $("kanaVoiced").checked = kanaChoice.voiced;
  $("kanaCombined").checked = kanaChoice.combined;
  setHidden("kanaSizes", kanaChoice.mode !== "random");
  const n = kanaCount();
  $("kanaGo").disabled = !n;
  $("kanaGo").textContent = n ? `Commencer · ${n} kana` : "Choisis hiragana ou katakana";
}

function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- Séance ----------

// table : afficher le tableau qui se remplit (mode « Tableau entier »).
function startKana(list, table) {
  session = {
    kana: { table, status: {} },   // status : kana → "ok" (juste du premier coup), "ko" (raté), "late" (raté puis réussi)
    queue: [...list],
    total: list.length,
    current: null, judged: false, failed: false, redo: null,
    history: [],   // pour « ← Précédent »
  };
  hideToast();
  showScreen("session");
  restoreTablet();
  nextCard();
}

function nextKanaCard() {
  const char = session.current = session.queue.shift(), k = KANA[char];
  session.judged = session.failed = false;
  clearStrokes();
  resetPad();
  $("workspace").classList.remove("revealed");
  $("verdict").textContent = "";
  $("verdict").className = "verdict";
  window.scrollTo(0, 0);

  $("lvl").textContent = k.script === "hira" ? "Hiragana" : "Katakana";
  $("strokes").textContent = STROKES[char].length + (STROKES[char].length > 1 ? " traits" : " trait");
  $("mean").textContent = k.romaji + (k.hint ? ` (${k.hint})` : "");
  $("finalCap").textContent = "Kana";
  renderKanaProgress();
  showCardSources([sourceLink("kanjivg", "tracés")]);

  // Ce qui n'existe que pour les kanji reste caché.
  ["known", "phase", "story", "explain", "result", "grade", "nextrow"].forEach(id => setHidden(id, true));
  setHidden("checkrow", false);
  $("back").disabled = !session.history.length;

  const finished = session.total - new Set([char, ...session.queue]).size;
  $("count").textContent = `${finished} / ${session.total} kana`;
  $("pbar").style.width = finished / session.total * 100 + "%";
}

// Un tableau ; la case de `current` montre « ? » (sinon elle donnerait la réponse).
function kanaTable(script, table, current) {
  const columns = KANA_TABLES[table];
  let html = "";
  for (let row = 0; row < columns[0].length; row++) for (let col = 0; col < 11; col++) {
    const cell = columns[col] && columns[col][row];
    if (!cell) { html += "<i></i>"; continue; }
    const kana = inScript(cell.kana, script), status = session.kana.status[kana];
    html += kana === current ? '<b class="now">?</b>' : status ? `<b class="${status}">${kana}</b>` : "<b></b>";
  }
  return `<div class="kana-table ${table}" lang="ja">${html}</div>`;
}

// Pendant la séance : seulement le tableau du kana en cours, pour laisser la place au dessin.
function renderKanaProgress() {
  setHidden("readings", !session.kana.table);
  const { script, table } = KANA[session.current];
  $("readings").innerHTML = session.kana.table ? kanaTable(script, table, session.judged ? null : session.current) : "";
}

function revealKana() {
  const char = session.current;
  setHidden("result", false);
  setHidden("checkrow", true);
  setHidden("grade", false);
  $("workspace").classList.add("revealed");
  renderStrokes(char);
  showAnswerOverlay(char);
  $("verdict").textContent = "Compare avec ton tracé, puis juge-toi honnêtement.";
}

function judgeKana(ok) {
  const char = session.current, { status } = session.kana;
  session.history.push({ char, queue: [...session.queue], status: { ...status } });
  session.judged = true;
  status[char] = !ok ? "ko" : status[char] ? "late" : "ok";
  if (ok) return;
  session.failed = true;   // effacer affiche alors le guide trait par trait
  session.redo = { k: char, gap: REDO_GAP };
  renderKanaProgress();
  setHidden("grade", true);
  setHidden("nextrow", false);
  $("nextLabel").textContent = "Suivant →";
  $("back").disabled = false;
  $("verdict").className = "verdict ko";
  $("verdict").textContent = session.queue.length ? "Raté ✗ — il revient un peu plus loin" : "Raté ✗ — encore une fois";
}

function judgeKanaCorrect() {
  const char = session.current;
  judgeKana(true);
  next();
  showToast(`Juste ✓ — ${char}`, goBack, 2500);
}

function goBackKana() {
  const { char, queue, status } = session.history.pop();
  session.queue = [char, ...queue];
  session.kana.status = status;
  session.redo = null;
  hideToast();
  showScreen("session");
  nextCard();
}

// Kana ratés au moins une fois, même s'ils ont été réussis ensuite.
const missedKana = () => Object.keys(session.kana.status).filter(k => session.kana.status[k] !== "ok");

function finishKana() {
  const { table, status } = session.kana, seen = Object.keys(status), missed = missedKana();
  $("eTitle").textContent = "Kana terminés";
  $("eOk").textContent = seen.length - missed.length;
  $("eKo").textContent = missed.length;
  $("eAll").textContent = seen.length;
  ["eGoal", "eStreak", "eKnown"].forEach(id => { $(id).textContent = ""; });

  setHidden("missWrap", table || !missed.length);   // le tableau montre déjà les ratés
  $("miss").innerHTML = missed.map(k => `<span class="jp">${k}</span>`).join("");
  const shown = new Set(seen.map(k => KANA[k].script + " " + KANA[k].table));
  $("kanaEnd").innerHTML = table && seen.length
    ? [...shown].map(s => kanaTable(...s.split(" "))).join("")
      + '<p class="note kana-legend"><span class="ok">■</span> juste · <span class="late">■</span> raté puis réussi · <span class="ko">■</span> raté</p>'
    : "";

  setHidden("kanaRedo", !missed.length);
  $("kanaRedo").textContent = missed.length > 1 ? `Refaire les ${missed.length} ratés` : "Refaire le raté";
  showScreen("end");
}

function initKana() {
  const choose = change => {
    Object.assign(kanaChoice, change);
    save(KANA_KEY, kanaChoice);
    renderKanaScreen();
  };
  $("openKana").onclick = () => { renderKanaScreen(); showScreen("kana"); window.scrollTo(0, 0); };
  $("kanaBack").onclick = () => { showScreen("home"); renderHome(); };
  document.querySelectorAll("#kana [data-script]").forEach(b => { b.onclick = () => choose({ [b.dataset.script]: !kanaChoice[b.dataset.script] }); });
  document.querySelectorAll("#kana [data-mode]").forEach(b => { b.onclick = () => choose({ mode: b.dataset.mode }); });
  document.querySelectorAll("#kana [data-size]").forEach(b => { b.onclick = () => choose({ size: b.dataset.size }); });
  $("kanaVoiced").onchange = e => choose({ voiced: e.target.checked });
  $("kanaCombined").onchange = e => choose({ combined: e.target.checked });
  $("kanaGo").onclick = () => {
    const table = kanaChoice.mode === "table", all = chosenKana();
    startKana(table ? all : shuffled(all).slice(0, kanaCount()), table);
  };
  $("kanaRedo").onclick = () => startKana(shuffled(missedKana()), false);
}
