// Kanji similaires : ceux qu'on confond, côte à côte, et un quiz pour les distinguer (écran #similarScreen).
//
// Deux listes :
// - « Ceux que tu confonds » : paires comptées quand on touche le kanji confondu après un « Raté » (js/session.js),
//   quand une réponse de review WaniKani est celle d'un kanji proche (js/wk-reviews.js), ou au quiz ;
// - les kanji de forme proche (Kanjium, Yencken : data/kanji.js) parmi ceux déjà vus, les plus ratés d'abord.
// Le quiz ne touche pas aux révisions.

// Paires confondues : « 待持 » (dans l'ordre Unicode) → [nombre, date du dernier changement].
// Synchronisées avec le compte : pour une paire, le changement le plus récent gagne (js/sync.js, src/store.js).
const KEY_CONFUSIONS = "kanji-confusions-v1";
let confusions = load(KEY_CONFUSIONS, {});
const saveConfusions = () => save(KEY_CONFUSIONS, confusions);
const pairKey = (a, b) => [a, b].sort().join("");

function mergeConfusions(incoming) {
  for (const pair in incoming || {}) {
    if (!confusions[pair] || incoming[pair][1] > confusions[pair][1]) confusions[pair] = incoming[pair];
  }
  saveConfusions();
}

// delta : +1 (confondus), −1 (annulé), ou null (« je ne les confonds plus »).
function countConfusion(a, b, delta = 1) {
  if (a === b || !KANJI_BY_CHAR[a] || !KANJI_BY_CHAR[b]) return;
  const key = pairKey(a, b), n = confusions[key] ? confusions[key][0] : 0;
  confusions[key] = [delta === null ? 0 : Math.max(0, n + delta), Date.now()];
  saveConfusions();
  persist();
}

// ---------- Groupes ----------

const GROUP_MAX = 4;
const SIMILAR_PAGE = 30;
const similarOf = char => [...kanjiInfo(char).similar].filter(c => KANJI_BY_CHAR[c]);

// Une paire confondue, avec les kanji proches des deux (待 持 → 侍). Les plus fréquentes d'abord.
function confusedGroups() {
  return Object.entries(confusions).filter(([, [n]]) => n > 0)
    .sort(([, a], [, b]) => b[0] - a[0] || b[1] - a[1])
    .map(([pair, [n]]) => {
      const [a, b] = [...pair], others = similarOf(a).filter(c => c !== b && similarOf(b).includes(c));
      return { chars: [a, b, ...others].slice(0, GROUP_MAX), pair: [a, b], n };
    });
}

// Kanji proches déjà vus, sans ceux de la première liste ni les groupes contenus dans un autre.
function seenGroups() {
  const taken = confusedGroups().map(g => g.chars), groups = [];
  const misses = chars => chars.reduce((sum, c) => sum + progress[c][3], 0);
  const candidates = KANJI.map(r => r[0]).filter(c => progress[c])
    .map(c => [c, ...similarOf(c).filter(s => progress[s])].slice(0, GROUP_MAX)).filter(g => g.length > 1)
    .sort((a, b) => b.length - a.length);
  for (const chars of candidates) {
    if (taken.some(t => chars.every(c => t.includes(c)))) continue;
    taken.push(chars);
    groups.push({ chars });
  }
  return groups.sort((a, b) => misses(b.chars) - misses(a.chars));   // tri stable : N5 d'abord à égalité
}

const firstMeaning = char => kanjiInfo(char).meanings[0].toLowerCase();

// Éléments qui distinguent chaque kanji du groupe : ceux que tous n'ont pas. Vide si rien n'est commun (土 / 士).
function distinctParts(chars) {
  const parts = chars.map(c => kanjiInfo(c).components);
  const common = parts[0].filter(p => parts.every(list => list.includes(p)));
  return parts.map(list => common.length ? list.filter(p => !common.includes(p)) : []);
}

// ---------- Écran ----------

let similarView = null;    // groupe affiché côte à côte, ou null
let similarQuiz = null;    // { groups, queue, total, right, current, answered, timer }
let similarShown = SIMILAR_PAGE;

function openSimilar() {
  similarShown = SIMILAR_PAGE;
  showSimilarList();
  showScreen("similarScreen");
}

function similarPage(title, html) {
  clearTimeout(similarQuiz && similarQuiz.timer);
  $("similarTitle").textContent = title;
  $("similarBody").innerHTML = html;
  window.scrollTo(0, 0);
}

function showSimilarList() {
  similarView = null;
  const confused = confusedGroups(), seen = seenGroups();
  const row = (g, list, i) => `<button class="sim-row" data-list="${list}" data-i="${i}"><span class="jp" lang="ja">${g.chars.join(" ")}</span>`
    + `<small>${g.pair ? g.pair.join(" ↔ ") : g.chars.map(c => esc(firstMeaning(c))).join(" · ")}</small>${g.n ? `<b>${g.n}×</b>` : ""}</button>`;
  similarPage("Kanji similaires", `
    <div class="panel"><h3>Ceux que tu confonds</h3>
      ${confused.length ? confused.map((g, i) => row(g, "confused", i)).join("")
        + '<div class="nextrow"><button class="primary" id="simTrain">M’entraîner sur mes confusions</button></div>'
        : '<p class="note">Rien pour l’instant. Quand tu rates un kanji, touche celui avec lequel tu l’as confondu : il arrivera ici. Les confusions repérées dans tes reviews WaniKani au clavier aussi.</p>'}
    </div>
    <div class="panel"><h3>À ne pas confondre, parmi tes kanji</h3>
      ${seen.length ? seen.slice(0, similarShown).map((g, i) => row(g, "seen", i)).join("") : '<p class="note">Apprends quelques kanji : ceux qui se ressemblent apparaîtront ici.</p>'}
      ${seen.length > similarShown ? `<div class="nextrow"><button class="ghost" id="simMore">Voir plus (${seen.length - similarShown})</button></div>` : ""}
    </div>
    <p class="card-sources">Sources : ${sourceLink("kanjium", "kanji proches")} / ${sourceLink("yencken", "").trim()}</p>`);
  const lists = { confused, seen };
  $("similarBody").querySelectorAll(".sim-row").forEach(b => { b.onclick = () => showSideBySide(lists[b.dataset.list][b.dataset.i]); });
  if (confused.length) $("simTrain").onclick = () => startSimilarQuiz(confused);
  if (seen.length > similarShown) $("simMore").onclick = () => {
    const y = window.scrollY;
    similarShown += SIMILAR_PAGE;
    showSimilarList();
    window.scrollTo(0, y);
  };
}

function showSideBySide(group) {
  similarView = group;
  const { chars, pair } = group, distinct = distinctParts(chars);
  const column = (c, i) => {
    const k = kanjiInfo(c);
    const reading = [...k.on.slice(0, 1).map(toKatakana), ...k.kun.slice(0, 1).map(formatKun)].join(" · ");
    const parts = isElementary(k) ? "" : k.components.map(p =>
      `<span class="sim-part${distinct[i].includes(p) ? " diff" : ""}"><b class="jp">${esc(p)}</b> ${esc(componentName(p))}</span>`).join("");
    return `<div class="sim-col"><div class="sim-square" data-char="${c}"></div><b>${esc(k.meanings.slice(0, 2).join(", ").toLowerCase())}</b>`
      + `<small class="jp" lang="ja">${esc(reading)}</small><small>${k.strokes} traits</small>${parts}</div>`;
  };
  similarPage("Côte à côte", `
    <div class="panel">
      <div class="sim-cols" style="--n:${chars.length}">${chars.map(column).join("")}</div>
      ${distinct.some(d => d.length) ? '<p class="note">En rouge : la partie qui change.</p>' : ""}
      <div class="sim-tools"><button class="ghost" id="simReplay">↻ Revoir les tracés</button><button class="ghost" id="simTrace">✍️ Tracer</button></div>
      <div class="actions"><button class="primary" id="simTest">Me tester</button></div>
      ${pair ? `<div class="nextrow"><button class="link" id="simForget">Je ne confonds plus ${pair.join(" et ")}</button></div>` : ""}
    </div>
    <p class="card-sources">Sources : ${[sourceLink("kanjidic", "sens et lectures"), sourceLink("kanjivg", "tracés et découpe"), sourceLink("kanjium", "kanji proches")].join(" · ")}</p>`);
  const squares = [...$("similarBody").querySelectorAll(".sim-square")];
  const replay = () => squares.forEach(animateSquare);
  $("simReplay").onclick = replay;
  $("simTrace").onclick = () => squares.forEach(traceSquare);
  $("simTest").onclick = () => startSimilarQuiz([group]);
  if (pair) $("simForget").onclick = () => { countConfusion(...pair, null); showSimilarList(); };
  replay();
}

// Tracé animé d'un carré, trait après trait (chaque carré à son rythme, tous en même temps).
function animateSquare(square) {
  const paths = STROKES[square.dataset.char] || [];
  square.classList.remove("tracing");
  square.onpointerdown = square.onpointermove = square.onpointerup = square.onpointercancel = null;
  square.innerHTML = svgBox(GRID + paths.map(d => `<path d="${d}" stroke="var(--line)" stroke-width="4.5"/>`).join("")
    + paths.map(d => `<path class="sp" d="${d}" stroke="var(--ink)" stroke-width="4.5"/>`).join(""), "100%");
  let delay = 0;
  square.querySelectorAll(".sp").forEach(p => {
    const len = p.getTotalLength(), duration = Math.max(260, len * 16);
    p.style.strokeDasharray = len;
    p.animate([{ strokeDashoffset: len }, { strokeDashoffset: 0 }], { duration, delay, fill: "both", easing: "ease-in-out" });
    delay += duration + 110;
  });
}

// Carré à repasser : le kanji en gris, l'encre par-dessus. « Tracer » à nouveau efface.
function traceSquare(square) {
  const paths = STROKES[square.dataset.char] || [];
  square.innerHTML = svgBox(GRID + paths.map(d => `<path d="${d}" stroke="var(--muted)" stroke-width="4.5" opacity=".3"/>`).join(""), "100%");
  square.classList.add("tracing");
  const svg = square.firstChild;
  let line = null;
  const add = e => {
    const r = svg.getBoundingClientRect();
    line.setAttribute("points", `${line.getAttribute("points") || ""} ${((e.clientX - r.left) * 109 / r.width).toFixed(1)},${((e.clientY - r.top) * 109 / r.height).toFixed(1)}`);
  };
  square.onpointerdown = e => {
    e.preventDefault();
    if (line) return;
    square.setPointerCapture(e.pointerId);
    line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    line.setAttribute("stroke", "var(--ink)");
    line.setAttribute("stroke-width", "3.5");
    svg.append(line);
    add(e);
    add(e);   // deux points au même endroit : un simple tap laisse une trace
  };
  square.onpointermove = e => { if (line) add(e); };
  square.onpointerup = square.onpointercancel = () => { line = null; };
}

// ---------- Quiz ----------

const QUIZ_MAX = 12;
const QUIZ_GAP = 3;          // une question ratée revient 3 questions plus loin
const QUIZ_NEXT_MS = 600;

const wordText = parts => parts.map(p => typeof p === "string" ? p : p[0]).join("");
const wordReading = parts => parts.map(p => typeof p === "string" ? p : p[1]).join("");
let allWords = null;   // « 待つ まつ » de tous les mots de l'appli, pour écarter les questions à deux réponses

function similarQuestions({ chars }) {
  if (!allWords) allWords = new Set(Object.values(WORDS).flat().map(([parts]) => wordText(parts) + " " + wordReading(parts)));
  const out = [];
  for (const c of chars) {
    const others = chars.filter(x => x !== c), meaning = kanjiInfo(c).meanings.slice(0, 2).join(", ").toLowerCase();
    if (!others.some(o => firstMeaning(o) === firstMeaning(c))) out.push({ chars, answer: c, kind: "sens", text: meaning });
    const word = (WORDS[c] || []).find(([parts]) => {
      const text = wordText(parts), reading = wordReading(parts);
      return text !== c && !others.some(o => text.includes(o) || allWords.has(text.replaceAll(c, o) + " " + reading));
    });
    if (word) out.push({ chars, answer: c, kind: "mot", text: wordText(word[0]).replaceAll(c, "＿"), full: wordText(word[0]), reading: wordReading(word[0]), mean: word[1] });
  }
  return out;
}

function startSimilarQuiz(groups) {
  const shuffle = list => list.map(x => [Math.random(), x]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
  // Les groupes sont dans l'ordre des plus confondus : on coupe après eux, puis on mélange.
  const queue = shuffle(groups.flatMap(similarQuestions).slice(0, QUIZ_MAX)).map(q => ({ ...q, options: shuffle(q.chars) }));
  similarQuiz = { groups, queue, total: queue.length, right: 0, missed: new Set(), current: null, answered: false };
  nextSimilarQuestion();
}

function nextSimilarQuestion() {
  const z = similarQuiz;
  if (!z.queue.length) return endSimilarQuiz();
  const q = z.current = z.queue.shift();
  z.answered = false;
  similarPage(`${z.total - new Set([q, ...z.queue]).size + 1} / ${z.total}`, `
    <div class="panel sim-quiz">
      <p class="note">${q.kind === "sens" ? "Lequel veut dire…" : "Complète le mot"}</p>
      <div class="sim-q">${q.kind === "sens" ? esc(q.text) : `<span class="jp" lang="ja">${esc(q.text)}</span><small class="jp" lang="ja">${esc(q.reading)}</small>`}</div>
      <div class="sim-options" lang="ja">${q.options.map(c => `<button class="jp" data-char="${c}">${c}</button>`).join("")}</div>
      <div id="simFeedback" role="status"></div>
    </div>`);
  $("similarBody").querySelectorAll(".sim-options button").forEach(b => { b.onclick = () => answerSimilar(b.dataset.char); });
}

function answerSimilar(char) {
  const z = similarQuiz, q = z.current;
  if (z.answered) return;
  z.answered = true;
  const ok = char === q.answer;
  $("similarBody").querySelectorAll(".sim-options button").forEach(b => {
    b.disabled = true;
    if (b.dataset.char === q.answer) b.classList.add("ok");
    else if (b.dataset.char === char) b.classList.add("ko");
  });
  if (ok) {
    if (!z.missed.has(q)) z.right++;
    z.timer = setTimeout(nextSimilarQuestion, QUIZ_NEXT_MS);
    return;
  }
  z.missed.add(q);
  countConfusion(q.answer, char);
  z.queue.splice(Math.min(QUIZ_GAP, z.queue.length), 0, q);
  const pair = [q.answer, char], distinct = distinctParts(pair);
  $("simFeedback").innerHTML = `<p class="verdict ko">${char}, c’est « ${esc(firstMeaning(char))} »</p>
    <div class="sim-diff">${pair.map((c, i) => `<div>${distinct[i].map(p => `<span><b class="jp">${esc(p)}</b> ${esc(componentName(p))}</span>`).join("")}
      <span><b class="jp plain">${c}</b> ${esc(firstMeaning(c))}</span></div>`).join("")}</div>
    ${q.kind === "mot" ? `<p class="note"><span class="jp">${esc(q.full)}</span> : ${esc(q.mean)}</p>` : ""}
    <div class="actions"><button class="primary" id="simNext">Suivant →</button></div>`;
  $("simNext").onclick = nextSimilarQuestion;
}

function endSimilarQuiz() {
  const z = similarQuiz;
  similarQuiz = null;
  similarPage("Terminé", `<div class="panel sim-quiz"><div class="sim-q">${z.right} / ${z.total}</div><p class="note">du premier coup</p>
    <div class="actions"><button class="ghost" id="simAgain">Recommencer</button><button class="primary" id="simDone">Kanji similaires</button></div></div>`);
  $("simAgain").onclick = () => startSimilarQuiz(z.groups);
  $("simDone").onclick = showSimilarList;
}

// ---------- Après un « Raté » (js/session.js) ----------

// Sous le verdict : toucher le kanji confondu le compte, le toucher à nouveau l'annule.
function offerConfusion(char) {
  const list = similarOf(char);
  if (!list.length) return;
  const box = document.createElement("div");
  box.className = "sim-ask";
  box.append("Tu l’as confondu avec ?");
  list.forEach(c => {
    const b = document.createElement("button");
    b.className = "ghost jp";
    b.textContent = c;
    b.setAttribute("aria-pressed", "false");
    b.onclick = () => {
      const on = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", String(on));
      countConfusion(char, c, on ? 1 : -1);
      b.blur();   // Entrée doit rester « Suivant »
    };
    box.append(b);
  });
  $("verdict").append(box);
}

function initSimilar() {
  $("openSimilar").onclick = openSimilar;
  $("similarBack").onclick = () => {
    if (similarQuiz) {
      const { groups, timer } = similarQuiz;
      clearTimeout(timer);
      similarQuiz = null;
      return similarView ? showSideBySide(groups[0]) : showSimilarList();
    }
    if (similarView) return showSimilarList();
    showScreen("home");
    renderHome();
  };
  document.addEventListener("keydown", e => {
    if (!similarQuiz || $("similarScreen").classList.contains("hide") || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const option = $("similarBody").querySelectorAll(".sim-options button")[+e.key - 1];
    if (option && !similarQuiz.answered) { e.preventDefault(); option.click(); }
    else if (e.key === "Enter" && $("simNext")) { e.preventDefault(); nextSimilarQuestion(); }
  });
}
