// Écrire en entier les mots des leçons WaniKani, entre les fiches et le quiz (écran #wkrWrite, js/wk-reviews.js).
//
// Une seule feuille par mot : une case par caractère (kana compris), collées, et une seule surface d'encre
// par-dessus, donc on écrit le mot d'un trait à l'autre sans changer de carré.
// - Kanji pas encore dans les cartes d'écriture : son modèle est d'abord montré dans sa case, à repasser.
// - Ensuite, tout le mot de tête, puis on se corrige. Un mot raté revient après les autres.
// Rien n'est enregistré, sauf si on ajoute soi-même un kanji nouveau à ses révisions.

const WRITE_CELL_MIN = 100, WRITE_CELL_MAX = 260;   // côté d'une case, en pixels
const WRITE_LOCK_MS = 400;                          // double-clic : voir ACTION_LOCK_MS (js/session.js)

let writing = null;   // { queue, total, word, chars, phase, strokes, taught, done, cols }

// Caractères à écrire (sans le « 〜 » des préfixes et suffixes).
const writeChars = word => [...word.chars.replace(/[〜～~]/g, "")];
const needsKanji = word => /\p{Script=Han}/u.test((word.chars || "").replace(/々/g, ""));
// Kanji du mot absents des cartes d'écriture (ni vus, ni « Je le maîtrise »).
const newKanjiOf = word => [...new Set(writeChars(word))].filter(c => /\p{Script=Han}/u.test(c) && c !== "々" && !progress[c]);

// words : [{ chars, meaning, reading }] ; done : appelé à la fin, ou quand on passe.
function startWriting(words, done) {
  writing = { queue: [...words], total: words.length, taught: new Set(), done };
  nextWritingWord();
}

function nextWritingWord() {
  const w = writing;
  if (!w.queue.length) return finishWriting();
  w.word = w.queue.shift();
  w.chars = writeChars(w.word);
  w.fresh = newKanjiOf(w.word);
  w.toTeach = w.fresh.filter(c => !w.taught.has(c));
  setWritingPhase(w.toTeach.length ? "model" : "recall");
}

function finishWriting() {
  const { done } = writing;
  writing = null;
  done();
}

// model : modèle des kanji nouveaux → recall : de tête → check : correction → missed : raté, réponse encore affichée.
function setWritingPhase(phase) {
  const w = writing;
  w.phase = phase;
  if (phase === "model" || phase === "recall") w.strokes = [];
  if (phase === "recall") w.toTeach.forEach(c => w.taught.add(c));
  $("wkrWriteN").textContent = `✍️ Écrire · mot ${w.total - new Set(w.queue).size} / ${w.total}`;
  const list = w.toTeach.join(" et ");
  $("wkrWriteTag").textContent = phase === "model" ? `${list} ${w.toTeach.length > 1 ? "sont nouveaux" : "est nouveau"} : repasse sur le modèle` : "De tête";
  $("wkrWriteTag").classList.toggle("phase", phase === "model");
  $("wkrWriteMean").textContent = w.word.meaning.toLowerCase();
  $("wkrWriteRead").textContent = w.word.reading;
  $("wkrWriteMsg").className = "verdict" + (phase === "missed" ? " ko" : "");
  $("wkrWriteMsg").textContent = phase === "check" ? "Compare avec ton tracé, puis juge-toi honnêtement."
    : phase === "missed" ? (w.queue.length ? "Raté ✗ — le mot revient après les autres" : "Raté ✗ — encore une fois") : "";
  setHidden("wkrWriteGrade", phase !== "check");
  setHidden("wkrWriteMain", phase === "check");
  $("wkrWriteGo").textContent = { model: "De tête →", recall: "Vérifier", missed: "Suivant →" }[phase] || "";
  renderWritingAdd();
  layoutWriting();
}

// Un bouton par kanji nouveau de la liste de l'appli, jamais pendant l'écriture de tête (il montrerait la réponse).
function renderWritingAdd() {
  const w = writing, box = $("wkrWriteAdd");
  box.replaceChildren(...(w.phase === "recall" ? [] : w.fresh.filter(c => KANJI_BY_CHAR[c])).map(c => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ghost";
    b.disabled = !!progress[c];
    b.textContent = progress[c] ? `${c} est dans tes révisions ✓` : `＋ ${c} à mes révisions`;
    b.onclick = () => {
      queueForReview(c);
      markIntroduced(c);
      persist();
      renderWritingAdd();
    };
    return b;
  }));
}

// ---------- Feuille ----------

// Nombre de cases par ligne et leur taille : le mot sur une ligne si possible, sinon des lignes équilibrées.
function layoutWriting() {
  const w = writing, sheet = $("wkrWriteSheet"), width = sheet.parentElement.clientWidth, n = w.chars.length;
  const perLine = Math.max(1, Math.floor(width / WRITE_CELL_MIN));
  const cols = Math.ceil(n / Math.ceil(n / perLine)), rows = Math.ceil(n / cols);
  const size = Math.floor(Math.min(WRITE_CELL_MAX, width / cols, Math.max(WRITE_CELL_MIN, (innerHeight - 340) / rows)));
  if (w.cols && w.cols !== cols && w.phase !== "check" && w.phase !== "missed") w.strokes = [];   // autre découpage : l'encre ne tomberait plus dans les cases
  w.cols = cols;
  w.size = size;
  sheet.style.width = size * cols + "px";
  sheet.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  const canvas = $("wkrWriteInk"), ratio = window.devicePixelRatio || 1;
  canvas.width = size * cols * ratio;
  canvas.height = size * rows * ratio;
  renderWritingCells();
  redrawWriting();
}

function renderWritingCells() {
  const w = writing, sheet = $("wkrWriteSheet");
  sheet.querySelectorAll(".write-cell").forEach(c => c.remove());
  sheet.prepend(...w.chars.map((c, i) => {
    const cell = document.createElement("div");
    cell.className = "write-cell";
    cell.innerHTML = writingModel(c, i);
    return cell;
  }));
}

// Contenu d'une case : modèle à repasser (trait suivant en rouge), réponse en rouge, ou rien.
function writingModel(char, i) {
  const w = writing, answer = w.phase === "check" || w.phase === "missed";
  if (!answer && !(w.phase === "model" && w.toTeach.includes(char))) return "";
  const paths = STROKES[char];
  if (!paths) return `<span class="jp${answer ? " answer" : ""}">${esc(char)}</span>`;   // pas de tracé : la police
  const line = (d, color, width) => `<path d="${d}" stroke="var(${color})" stroke-width="${width}"/>`;
  if (answer) return `<div class="answer">${svgBox(paths.map(d => line(d, "--red", 6)).join(""), "100%")}</div>`;
  const next = w.strokes.filter(s => cellOf(s) === i).length, d = paths[next];
  let inner = `<g opacity=".3">${paths.map(p => line(p, "--muted", 4.5)).join("")}</g>`;
  if (d) {
    const [x, y] = strokeStart(d);
    inner += line(d, "--red", 4.5) + `<circle cx="${x}" cy="${y}" r="3.6" fill="var(--red)"/>`;
  }
  return svgBox(inner, "100%");
}

// Case où un trait commence. Les points sont en cases (1 = une case), pas en pixels.
const cellOf = stroke => Math.floor(stroke[0][1]) * writing.cols + Math.floor(stroke[0][0]);

function redrawWriting() {
  const c = $("wkrWriteInk"), g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
  writing.strokes.forEach(s => inkWriting(s, 0));
}

// Dessine un trait à partir de son point `from`.
function inkWriting(stroke, from) {
  const c = $("wkrWriteInk"), g = c.getContext("2d"), k = c.width / writing.cols;
  g.strokeStyle = cssVar("--ink");
  g.lineCap = g.lineJoin = "round";
  for (let i = Math.max(1, from); i < Math.max(2, stroke.length); i++) {
    const a = stroke[i - 1], b = stroke[i] || a;   // un seul point : un tap laisse une trace
    g.lineWidth = (a[2] + b[2]) / 2 * k;
    g.beginPath();
    g.moveTo(a[0] * k, a[1] * k);
    g.lineTo(b[0] * k, b[1] * k);
    g.stroke();
  }
}

// Après un trait ajouté ou retiré : le modèle passe au trait suivant.
function writingChanged() {
  redrawWriting();
  if (writing.phase === "model") renderWritingCells();
}

const undoWriting = () => { writing.strokes.pop(); writingChanged(); };
const clearWriting = () => { writing.strokes = []; writingChanged(); };

function writingMain() {
  if (writing.phase === "model") setWritingPhase("recall");
  else if (writing.phase === "recall") setWritingPhase("check");
  else if (writing.phase === "missed") nextWritingWord();
}

function judgeWriting(ok) {
  if (writing.phase !== "check") return;
  if (ok) return nextWritingWord();
  setWritingPhase("missed");
  writing.queue.push(writing.word);
}

function initWriting() {
  const canvas = $("wkrWriteInk");
  let current = null, erasing = false;
  const shown = () => writing && !$("wkr").classList.contains("hide") && !$("wkrWrite").classList.contains("hide");
  const point = e => {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / writing.size, (e.clientY - r.top) / writing.size, brushWidth(e) / SIZE];
  };
  const erase = ([x, y]) => {
    const r = ERASER / SIZE, kept = writing.strokes.filter(s => !s.some(p => Math.hypot(p[0] - x, p[1] - y) < r));
    if (kept.length !== writing.strokes.length) { writing.strokes = kept; writingChanged(); }
  };
  canvas.addEventListener("contextmenu", e => e.preventDefault());
  canvas.addEventListener("pointerdown", e => {
    e.preventDefault();
    if (current) return;   // un 2e doigt ou la paume
    if (e.button === 2) return undoWriting();
    try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
    erasing = e.button === 5 || (e.buttons & 32) !== 0;
    if (erasing) return erase(point(e));
    current = { id: e.pointerId, stroke: [point(e)] };
    writing.strokes.push(current.stroke);
    inkWriting(current.stroke, 0);
  });
  canvas.addEventListener("pointermove", e => {
    if (erasing) return erase(point(e));
    if (!current || e.pointerId !== current.id) return;
    const from = current.stroke.length, events = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    for (const ev of events.length ? events : [e]) current.stroke.push(point(ev));
    inkWriting(current.stroke, from);
  });
  ["pointerup", "pointercancel"].forEach(t => canvas.addEventListener(t, e => {
    erasing = false;
    if (!current || e.pointerId !== current.id) return;
    current = null;
    if (writing) writingChanged();
  }));
  window.addEventListener("resize", () => { if (shown()) layoutWriting(); });

  $("wkrWriteUndo").onclick = undoWriting;
  $("wkrWriteClear").onclick = clearWriting;
  $("wkrWriteGo").onclick = writingMain;
  $("wkrWriteNo").onclick = () => judgeWriting(false);
  $("wkrWriteYes").onclick = () => judgeWriting(true);
  $("wkrWriteSkip").onclick = finishWriting;

  let lockUntil = 0;
  $("wkrWrite").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    b.blur();   // sinon Entrée le déclencherait à nouveau
    if (!b.closest(".actions")) return;
    if (performance.now() < lockUntil) { e.stopImmediatePropagation(); e.preventDefault(); return; }
    lockUntil = performance.now() + WRITE_LOCK_MS;
  }, true);

  // Mêmes touches que la séance d'écriture (js/session.js).
  document.addEventListener("keydown", e => {
    if (!shown() || e.altKey || e.isComposing) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const action = ctrl ? (e.key.toLowerCase() === "z" ? undoWriting : null)
      : e.repeat || document.activeElement.tagName === "BUTTON" ? null
      : { Enter: writingMain, 1: () => judgeWriting(false), 2: () => judgeWriting(true), Delete: clearWriting, Backspace: clearWriting }[e.key];
    if (action) { e.preventDefault(); action(); }
  });
}
