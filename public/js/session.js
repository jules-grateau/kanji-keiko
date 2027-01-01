// Session d'entraînement : une carte par kanji, l'utilisateur l'écrit puis se corrige.

let session = null;
// Une séance de kana (js/kana.js) utilise le même écran et les mêmes boutons : session.kana est alors rempli,
// et les étapes qui diffèrent (carte, réponse, retour, fin) passent par js/kana.js.
// Écart avant qu'un kanji raté revienne : REDO_GAP puis RELEARN_GAP cartes (constantes dans srs.js).

function showScreen(id) {
  ["login", "home", "settings", "srsInfo", "sources", "catalog", "kana", "similarScreen", "readScreen", "session", "end", "wkr"].forEach(x => $(x).classList.toggle("hide", x !== id));
  document.body.classList.toggle("focus", ["session", "kana", "similarScreen", "readScreen", "catalog", "settings", "srsInfo", "sources", "wkr"].includes(id));   // on masque le titre pour gagner de la place
  document.body.classList.toggle("wkr-wide", id === "wkr");   // reviews WaniKani : grille de cartes, sur toute la largeur
  document.body.classList.toggle("on-home", id === "home");    // bouton ⚙ Réglages dans l'en-tête
  document.body.classList.toggle("catalog", id === "catalog");   // écran à hauteur fixe (voir style.css)
  if (id !== "session") leaveTablet(true);   // fin de séance : on quitte le plein écran (tablet.js), sans oublier le choix
}

// Deux sortes de séances, séparées : « review » (révisions dues) et « learn » (nouveaux kanji).
// extraNew : nouveaux kanji en plus de l'objectif (bouton « + 5 en plus »).
//
// Apprendre : chaque nouveau kanji est d'abord présenté (carte « Découverte » : COPY_PASSES passages
// sur le modèle, rien à juger), puis écrit de tête tout de suite (E = 1er essai, ne compte pas), puis
// de nouveau de tête un peu plus loin (T) : D1 E1 D2 E2 D3 E3 T1 T2 T3 D4…
// Seul T le fait entrer dans les révisions et compter pour l'objectif.
function startSession(mode, extraNew = 0) {
  const queue = mode === "review" ? dueKanji() : freshKanji(extraNew);
  session = {
    mode,
    queue: [...queue],
    total: queue.length,   // kanji de la séance (un kanji remplacé après « Je le maîtrise » cède sa place)
    fresh: new Set(mode === "learn" ? queue : []),   // nouveaux kanji : leur 1re réponse compte pour l'objectif
    toDiscover: new Set(mode === "learn" ? queue : []),   // pas encore présentés : leur prochaine carte est une découverte
    discovering: false,   // carte affichée = découverte ?
    pass: 1,              // découverte : passage en cours sur le modèle (1 … COPY_PASSES)
    warmup: new Set(),    // découverts, pas encore réussis au 1er essai : leur prochaine carte ne compte pas
    warming: false,       // carte affichée = 1er essai ?
    current: null,     // kanji affiché
    judged: false,     // réponse déjà jugée ?
    redo: null,        // { k, gap } : kanji à réinsérer dans la file, après `gap` cartes
    learning: {},      // kanji ratés en réapprentissage → réussites encore nécessaires dans la séance
    done: 0, ok: 0, ko: 0,
    known: 0,                // marqués « Je le maîtrise » pendant la session
    seen: new Set(),
    missed: [],
    streakExtended: false,   // première carte de la journée faite pendant cette session ?
    history: [],             // réponses données, pour « ← Précédent » (voir goBack)
  };
  showScreen("session");
  restoreTablet();   // plein écran si c'était le choix la dernière fois (tablet.js)
  nextCard();
}

// Affiche la carte suivante : sens et lectures, zone de dessin vierge.
function nextCard() {
  if (!session.queue.length) return finishSession();
  if (session.kana) return nextKanaCard();
  const k = kanjiInfo(session.current = session.queue.shift());
  setHidden("known", false);
  $("finalCap").textContent = "Kanji";
  session.judged = false;
  session.discovering = session.toDiscover.has(k.char);
  session.warming = session.warmup.has(k.char);
  session.failed = false;   // « Raté » sur cette carte : effacer affiche alors le guide trait par trait
  session.pass = 1;
  clearStrokes();
  resetPad();
  $("workspace").classList.remove("revealed");
  $("verdict").textContent = "";
  window.scrollTo(0, 0);   // si on était descendu lire l'explication

  $("lvl").textContent = "N" + k.level;
  $("strokes").textContent = k.strokes + " traits";
  $("mean").textContent = k.meanings.map(m => m.toLowerCase()).join(" · ");
  $("readings").innerHTML = k.on.map(x => `<span class="pill on"><em>音</em>${esc(toKatakana(x))}</span>`)
    .concat(k.kun.map(x => `<span class="pill kun"><em>訓</em>${esc(formatKun(x))}</span>`))
    .join("") + `<div class="words" id="words"></div>`;
  renderWords(k.char, false);
  setHidden("readings", settings.hard);   // mode difficile : sens seul (mots compris, ils donneraient les lectures)
  renderCardSources(k.char, false);

  setHidden("result", true);
  setHidden("story", true);
  setHidden("checkrow", false);
  setHidden("grade", true);
  setHidden("nextrow", true);
  $("explain").open = false;

  $("back").disabled = !session.history.length;

  // Progression en kanji : un kanji est fini quand il n'a plus de carte dans la séance
  // (la file contient déjà le kanji à refaire).
  const finished = session.total - new Set([session.current, ...session.queue]).size;
  $("count").textContent = finished + " / " + session.total + " kanji";
  $("pbar").style.width = (finished / session.total * 100) + "%";

  setHidden("phase", !session.discovering && !session.warming);
  $("phase").textContent = session.discovering ? "Découverte" : "1er essai";
  if (session.discovering) showDiscovery(k.char);
}

// Carte « Découverte » : le guide trait par trait dans la zone de dessin (pad.js) montre l'ordre et le sens,
// donc pas de colonne « Ordre / Kanji » à côté (le carré reste centré) ;
// trait par trait et décorticage en dessous. On le repasse COPY_PASSES fois (« Encore » efface et passe
// au suivant), pour prendre le geste. Rien à juger.
function showDiscovery(char) {
  setHidden("readings", false);
  setHidden("checkrow", true);
  setHidden("explain", false);
  setHidden("result", false);
  setHidden("story", false);
  setHidden("nextrow", false);
  renderWords(char, true);
  renderStrokes(char);
  showStrokeGuide(char);
  renderExplanation(char);
  renderCardSources(char, true);
  $("explain").open = true;
  $("verdict").className = "verdict";
  showPass();
}

// Découverte : où on en est des passages, et le bouton qui va avec (« Encore » puis « Suivant »).
function showPass() {
  const last = session.pass >= COPY_PASSES;
  $("nextLabel").textContent = last ? "Suivant →" : "Encore ↻";
  $("verdict").textContent = `Repasse sur le modèle : ${session.pass} / ${COPY_PASSES}`
    + (last ? ". Ensuite, tu l’écris de tête." : "");
}

// « Encore » : passage suivant sur le modèle, carré effacé.
function nextPass() {
  session.pass++;
  clearDrawing();
  showPass();
}

// Fin de la découverte : le kanji revient tout de suite, à écrire de tête (1er essai).
function discovered() {
  const char = session.current;
  remember(char);
  session.toDiscover.delete(char);
  session.warmup.add(char);
  session.discovering = false;
  session.done++;
  session.redo = { k: char, gap: 0 };
  next();
}

// 1er essai, juste après la découverte : rien n'est enregistré dans les révisions.
// Réussi → le vrai test, RECALL_GAP nouveaux kanji plus loin.
// Raté → la réponse reste affichée, et il revient au même écart pour un nouvel essai.
function judgeWarmup(ok) {
  const char = session.current;
  remember(char);
  session.judged = true;
  session.done++;
  session.seen.add(char);
  if (ok) session.warmup.delete(char); else session.failed = true;
  session.redo = { k: char, gap: RECALL_GAP };
  setHidden("grade", true);
  const v = $("verdict");
  v.className = "verdict " + (ok ? "ok" : "ko");
  v.textContent = ok ? "Juste ✓ — encore une fois de tête dans quelques cartes"
    : "Raté ✗ — regarde bien la réponse, il revient dans quelques cartes";
  if (!ok) offerConfusion(char);
  setHidden("nextrow", false);
  $("nextLabel").textContent = "Suivant →";
  $("back").disabled = false;
}

// Montre la réponse par-dessus le tracé ; l'utilisateur s'auto-évalue ensuite.
function reveal() {
  if (!session || session.judged || session.discovering || !$("result").classList.contains("hide")) return;
  if (session.kana) return revealKana();
  const char = session.current;

  setHidden("explain", false);
  setHidden("result", false);
  setHidden("story", false);
  setHidden("checkrow", true);
  $("workspace").classList.add("revealed");
  setHidden("readings", false);
  renderWords(char, true);
  renderStrokes(char);
  showAnswerOverlay(char);
  renderExplanation(char);
  renderCardSources(char, true);

  setHidden("grade", false);
  $("verdict").textContent = "Compare avec ton tracé, puis juge-toi honnêtement.";
  $("verdict").className = "verdict";
}

// ---------- Historique : « ← Précédent » ----------

// Avant chaque réponse, on note l'entrée du kanji et l'état de la session pour pouvoir tout annuler.
function remember(char) {
  session.history.push({
    char,
    entryBefore: progress[char] ? [...progress[char]] : null,
    state: {
      queue: [...session.queue], redo: session.redo, learning: { ...session.learning }, toDiscover: new Set(session.toDiscover),
      warmup: new Set(session.warmup),
      done: session.done, ok: session.ok, ko: session.ko, known: session.known,
      seen: new Set(session.seen), missed: [...session.missed],
    },
  });
}

// Annule la dernière réponse et réaffiche ce kanji, vierge, pour le refaire.
// Un même kanji peut avoir deux réponses d'affilée (Raté puis « Je le maîtrise ») : on annule les deux.
function goBack() {
  if (!session || !session.history.length) return;
  if (session.kana) return goBackKana();
  const char = session.history[session.history.length - 1].char;
  let entry;
  while (session.history.length && session.history[session.history.length - 1].char === char) entry = session.history.pop();

  restoreEntry(char, entry.entryBefore);
  persist();
  Object.assign(session, entry.state);
  session.queue.unshift(char);
  hideToast();
  showScreen("session");
  nextCard();
}

// ---------- Réponses ----------

function judge(ok) {
  if (session.kana) return judgeKana(ok);
  if (session.warming) return judgeWarmup(ok);
  const char = session.current;
  remember(char);
  session.judged = true;
  setHidden("grade", true);

  // days = délai avant la prochaine révision, ou null si le kanji revient plus loin dans la séance.
  let days = null;
  if (!ok) {
    // Raté : −2 boîtes, revient dans 4 cartes, et devra être réussi 2 fois avant de repartir.
    answerWrong(char);
    session.failed = true;
    session.learning[char] = RELEARN_SUCCESSES;
    session.redo = { k: char, gap: REDO_GAP };
    session.ko++;
    if (!session.missed.includes(char)) session.missed.push(char);
  } else if (session.learning[char]) {
    // Réapprentissage : encore une réussite à faire plus loin, ou c'est fini et il repart.
    session.ok++;
    if (--session.learning[char] > 0) {
      relearnStep(char);
      session.redo = { k: char, gap: RELEARN_GAP };
    } else {
      delete session.learning[char];
      days = relearnDone(char);
    }
  } else {
    session.ok++;
    days = answerRight(char);
  }
  if (markActiveToday()) session.streakExtended = true;
  if (session.fresh.has(char)) markIntroduced(char);
  session.seen.add(char);
  session.done++;
  persist();

  const v = $("verdict");
  v.className = "verdict " + (ok ? "ok" : "ko");
  v.textContent = !ok ? `Raté ✗ — il revient dans ${REDO_GAP} cartes`
    : days === null ? "Juste ✓ — encore une fois plus loin dans la séance"
    : "Juste ✓ — prochain passage dans " + (days > 1 ? days + " jours" : "1 jour");
  if (!ok) offerConfusion(char);   // js/similar.js
  $("explain").open = !ok;   // en cas d'erreur, on déplie directement l'explication
  setHidden("nextrow", false);
  $("nextLabel").textContent = "Suivant →";
  $("back").disabled = false;
  return days;
}

// « J'avais juste » : on enchaîne directement, le verdict s'affiche dans le bandeau du bas.
function judgeCorrect() {
  if (session.kana) return judgeKanaCorrect();
  const char = session.current;
  if (session.warming) {
    judge(true);
    next();
    return showToast("Juste ✓ — " + char + " revient dans quelques cartes, de tête.", goBack, 3500);
  }
  const days = judge(true);
  next();
  const when = days === null ? "plus loin dans la séance" : days > 1 ? "dans " + days + " jours" : "demain";
  showToast("Juste ✓ — " + char + " revient " + when + ".", goBack, 3500);
}

// « Je le maîtrise » : le kanji sort des révisions et on passe directement à la suite.
function markCurrentKnown() {
  const char = session.current;
  remember(char);
  // Nouveau kanji pas encore répondu : il ne compte pas pour l'objectif, un autre prend sa place.
  if (session.fresh.has(char) && !introducedToday().includes(char)) {
    const replacement = newKanji().find(k => k !== char && !session.fresh.has(k));
    if (replacement) { session.queue.push(replacement); session.fresh.add(replacement); session.toDiscover.add(replacement); }
  }
  session.toDiscover.delete(char);
  session.warmup.delete(char);
  markKnown(char);
  if (session.redo && session.redo.k === char) session.redo = null;
  delete session.learning[char];
  session.missed = session.missed.filter(k => k !== char);
  session.known++;
  session.seen.add(char);
  if (!session.judged) session.done++;   // déjà compté si on l'avait jugé avant
  persist();
  nextCard();

  showToast(char + " ne te sera plus proposé.", goBack);
}

// Tout effacer. Après « Raté », la réponse rouge laisse la place au guide trait par trait :
// on s'entraîne sur le bon tracé avant de passer à la suite.
function clearCard() {
  clearDrawing();
  if (session && session.failed) showStrokeGuide(session.current);
}

function next() {
  if (session.discovering) return session.pass < COPY_PASSES ? nextPass() : discovered();
  if (session.redo) {
    session.queue.splice(Math.min(session.redo.gap, session.queue.length), 0, session.redo.k);
    session.redo = null;
  }
  nextCard();
}

// Section « Décortiquer ce kanji » : composants, famille phonétique, kanji à ne pas confondre,
// liens vers des astuces écrites par des humains, et note perso.
// Famille phonétique : « [青] セイ — 青 donne le son de 晴 », puis les kanji de la famille et leur lecture on.
// Mots courants (data/words.js). Avant Vérifier : en hiragana seulement, sinon le mot montrerait le kanji
// à écrire ; la partie lue par ce kanji est en couleur. Ensuite : kanji + furigana, ce kanji en couleur.
// Avec une clé WaniKani : les mots WaniKani (js/wanikani.js), avec leur étape SRS ou « à apprendre ».
function renderWords(char, revealed) {
  const words = wkWords(char) || (WORDS[char] || []).map(([parts, mean]) => ({ parts, mean }));
  $("words").innerHTML = words.map(w => {
    const jp = w.parts.map(p => {
      if (typeof p === "string") return esc(p);
      const [kanji, kana] = p, hit = kanji.includes(char) ? ' class="hit"' : "";
      return revealed ? `<ruby${hit}>${esc(kanji)}<rt>${esc(kana)}</rt></ruby>` : `<span${hit}>${esc(kana)}</span>`;
    }).join("");
    return `<div class="word"><span class="jp${revealed ? "" : " kana"}">${jp}</span><span class="w-mean">${esc(w.mean)}</span>`
      + `<span class="w-tag">${wkWordTag(w)}</span></div>`;
  }).join("");
  setHidden("words", !words.length);
}

function renderPhonetic(k) {
  const p = phoneticFamily(k);
  setHidden("phon", !p || !p.family.length);
  if (!p || !p.family.length) return;
  const intro = p.self
    ? `${esc(k.char)} sert lui-même de composant phonétique. On le retrouve dans :`
    : `${esc(p.key)} donne le son de ${esc(k.char)}. Même composant, même famille :`;
  $("phon").innerHTML = `<p class="phon-title">🔊 Famille phonétique</p>
    <div class="phon-head"><span class="phon-key jp">${esc(p.key)}</span><span class="phon-read jp">${esc(toKatakana(p.reading))}</span></div>
    <p class="note">${intro}</p>
    <div class="phon-fam">${p.family.map(f =>
      `<span class="fam"><b class="jp">${esc(f.char)}</b><small class="jp">${esc(toKatakana(f.on))}</small></span>`).join("")}</div>`;
}

// Bloc « origine » : les kanji dont il est fait (KanjiVG), son origine (Wiktionary) et la note perso.
const ORIGIN_TYPES = {
  p: ["Pictogramme", "Le dessin d'une chose."],
  i: ["Symbole", "Un signe qui représente une idée (un trait pour « un », un repère au-dessus pour « en haut »)."],
  ic: ["Idéogramme composé", "Plusieurs éléments dont les sens se combinent."],
  psc: ["Idéophonogramme", "Un élément donne le sens, un autre donne la prononciation (en chinois ancien)."],
  "?": ["Origine incertaine", "Les spécialistes ne sont pas d'accord, ou ne savent pas."],
};

// Un élément de l'origine, avec son nom s'il en a un.
const originPart = c => { const n = componentName(c); return `<b class="jp">${esc(c)}</b>${n ? " " + esc(n) : ""}`; };

// Avec une clé WaniKani et un kanji présent sur WaniKani : radicaux et mnémos WaniKani à la place (js/wanikani.js).
function renderStory(k) {
  if (wkRenderStory(k.char)) return;
  $("comps").innerHTML = isElementary(k) ? ""
    : k.components.map(c => `<div class="comp"><b>${esc(c)}</b><span>${esc(componentName(c) || "—")}</span></div>`).join('<span class="plus">+</span>');
  setHidden("comps", isElementary(k));

  const o = ORIGINS[k.char];
  const wikt = `<a href="https://en.wiktionary.org/wiki/${encodeURIComponent(k.char)}#Glyph_origin" target="_blank" rel="noopener noreferrer">Wiktionary ↗</a>`;
  if (!o) { $("origin").innerHTML = `<p class="origin-head">Origine</p><p class="origin-text">Pas encore rédigée : ${wikt}</p>`; return; }
  const [label, help] = ORIGIN_TYPES[o.t] || ORIGIN_TYPES["?"];
  const sound = (o.p || []).filter(([, r]) => r === "p"), sense = (o.p || []).filter(([, r]) => r === "s");
  let text = o.x;
  if (!text && sense.length && sound.length)   // idéophonogramme sans texte rédigé : phrase type
    text = sense.map(([c]) => originPart(c)).join(", ") + " donne le sens, " + sound.map(([c]) => originPart(c)).join(", ") + " le son.";
  else text = esc(text || "");
  const parts = o.p && o.p.length && o.x
    ? `<p class="origin-parts">${o.p.map(([c, r]) => originPart(c) + (r === "s" ? " <i>sens</i>" : r === "p" ? " <i>son</i>" : "")).join(" + ")}</p>` : "";
  $("origin").innerHTML = `<p class="origin-head">Origine · <span title="${esc(help)}">${label}</span>`
    + (o.f ? ` · forme ancienne <b class="jp">${esc(o.f)}</b>` : "") + `<span class="origin-src">${wikt}</span></p>`
    + parts + `<p class="origin-text">${text}</p>`;
}

function renderExplanation(char) {
  const k = kanjiInfo(char);
  renderStory(k);
  renderPhonetic(k);
  const similar = similarText(k);
  $("similar").textContent = similar ? "Ne pas confondre avec " + similar + "." : "";
  setHidden("similar", !similar);
  $("links").innerHTML = externalLinks(k).map(l =>
    `<a class="ghost" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.name)} ↗</a>`).join("");
  $("note").value = notes[char] || "";
}

function finishSession() {
  if (!session) return;
  setHidden("kanaEnd", !session.kana);
  setHidden("kanaRedo", true);
  if (session.kana) return finishKana();
  $("eOk").textContent = session.ok;
  $("eKo").textContent = session.ko;
  $("eAll").textContent = session.seen.size;
  const g = goalInfo();
  $("eTitle").textContent = session.mode === "review" ? "Révisions terminées" : "Apprentissage terminé";
  $("eGoal").textContent = session.mode === "review" ? "" : g.reached
    ? `🎯 Objectif du jour atteint : ${g.done} / ${g.goal} ✓`
    : `🎯 ${g.done} / ${g.goal} nouveaux aujourd’hui`;
  const { count } = streakInfo();
  $("eStreak").textContent = count
    ? "🔥 " + (session.streakExtended ? "Série prolongée : " : "Série : ") + plural(count)
    : "";
  $("eKnown").textContent = session.known
    ? session.known + (session.known > 1 ? " kanji marqués comme maîtrisés." : " kanji marqué comme maîtrisé.")
    : "";
  setHidden("missWrap", !session.missed.length);
  $("miss").innerHTML = session.missed.map(k => `<span class="jp">${esc(k)}</span>`).join("");
  showScreen("end");
}

function initSession() {
  $("reviewBtn").onclick = () => startSession("review");
  $("learnBtn").onclick = () => startSession("learn", goalInfo().reached ? EXTRA_STEP : 0);
  $("quit").onclick = finishSession;
  $("again").onclick = () => { showScreen("home"); renderHome(); };

  $("check").onclick = reveal;
  $("gy").onclick = judgeCorrect;
  $("back").onclick = goBack;
  $("gn").onclick = () => judge(false);
  $("next").onclick = next;
  $("known").onclick = markCurrentKnown;
  $("animBox").onclick = () => { if ($("anim").innerHTML) playStrokeAnimation(); };

  // Ctrl+Z (ou Cmd+Z) : retirer le dernier trait, sauf quand on écrit sa note.
  document.addEventListener("keydown", e => {
    const inSession = session && !$("session").classList.contains("hide");
    if (inSession && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && document.activeElement.tagName !== "TEXTAREA") {
      e.preventDefault();
      undoStroke();
    }
  });

  // Touche Entrée : Vérifier tant que la réponse est cachée, Suivant une fois qu'elle est jugée (ou en découverte).
  document.addEventListener("keydown", e => {
    const inSession = session && !$("session").classList.contains("hide");
    const typing = ["BUTTON", "TEXTAREA", "INPUT"].includes(document.activeElement.tagName);
    if (e.key !== "Enter" || !inSession || typing) return;
    e.preventDefault();
    if (session.judged || session.discovering) next(); else reveal();
  });

  // 1 / 2 : Raté / J'avais juste ; Suppr ou Retour arrière : tout effacer.
  // Pratique avec une tablette graphique : on les met sur les touches de la tablette.
  document.addEventListener("keydown", e => {
    const inSession = session && !$("session").classList.contains("hide");
    const typing = ["TEXTAREA", "INPUT"].includes(document.activeElement.tagName);
    if (!inSession || typing || e.ctrlKey || e.metaKey || e.altKey) return;
    const grading = !$("grade").classList.contains("hide");
    if (grading && (e.key === "1" || e.key === "2")) { e.preventDefault(); $(e.key === "1" ? "gn" : "gy").click(); }
    else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); clearCard(); }
  });

  // Les boutons du tracé ne gardent pas le focus : sinon Entrée les déclencherait au lieu de Vérifier.
  ["undo", "clear"].forEach(id => $(id).addEventListener("click", e => e.currentTarget.blur()));
  $("clear").onclick = clearCard;

  // Double-clic : le bouton suivant (Raté → Suivant, Vérifier → Raté…) apparaît sous le curseur,
  // le 2e clic le déclencherait. Après un clic sur un bouton d'action, on ignore les autres
  // pendant ACTION_LOCK_MS (un vrai clic volontaire vient toujours plus tard).
  const ACTION_LOCK_MS = 400;
  let actionLockUntil = 0;
  $("session").addEventListener("click", e => {
    if (!e.target.closest(".actions button")) return;
    if (performance.now() < actionLockUntil) { e.stopImmediatePropagation(); e.preventDefault(); return; }
    actionLockUntil = performance.now() + ACTION_LOCK_MS;
  }, true);

  // Note perso : sauvegardée à chaque frappe et marquée pour la synchro.
  $("note").addEventListener("input", e => {
    if (!session) return;
    notes[session.current] = e.target.value;
    dirtyNotes[session.current] = 1;
    saveNotes();
    persist();
  });
}
