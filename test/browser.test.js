// La vraie page dans Chrome sans fenêtre, contre server.js et le faux WaniKani :
// séances complètes, carte ratée qui revient, Échap avant et après le départ, au doigt, erreurs d'envoi,
// file d'attente qui survit à un rechargement, token absent, démo, téléphone, et l'écriture des kanji.
// Sans Chrome (ou Edge) installé, ces tests sont sautés (CHROME_PATH pour en indiquer un).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const { startServer, sessionCookie, setKey, launchChrome, findChrome, sleep } = require("./helpers");
const { AUDIO, createFakeWanikani, TOKEN, TOKEN_READ_ONLY, TOKEN_NO_START, ANSWERS, SUBJECTS, LESSONS, LESSON_ANSWERS } = require("./fake-wanikani");
const KANJI = SUBJECTS.filter(x => x.object === "kanji").map(x => x.data.characters);

const SHOTS = process.env.SHOTS_DIR || os.tmpdir();   // captures d'écran (ordinateur, téléphone)
const skip = findChrome() ? false : "Chrome introuvable (CHROME_PATH)";

// État de l'écran : cartes affichées (kanji ou mot de chaque place) et champ qui a le focus.
const STATE = `(() => {
  const vis = id => !document.getElementById(id).classList.contains("hide");
  const slots = [...document.querySelectorAll("#wkrGrid .wkr-slot")];
  const tiles = slots.map(s => { const t = s.querySelector(".wkr-tile"); return t ? t.querySelector(".wkr-char").textContent : null; });
  // Seul un champ où l'on peut écrire compte : après la dernière réponse, le focus peut rester sur un champ juste
  // (lecture seule) le temps que la carte parte.
  const a = document.activeElement, f = a && a.closest && !a.readOnly && a.closest(".wkr-f");
  return { done: vis("wkrDone"), playing: vis("wkrPlay"), tiles,
    focus: f ? { chars: f.closest(".wkr-tile").querySelector(".wkr-char").textContent, k: f.dataset.k,
      bad: f.classList.contains("wkr-bad"), slot: slots.indexOf(f.closest(".wkr-slot")),
      two: f.closest(".wkr-tile").querySelectorAll(".wkr-f").length === 2 } : null };
})()`;
const STOP = Symbol("stop");
const text = id => `document.getElementById(${JSON.stringify(id)}).textContent`;
const field = (chars, k) => `[...document.querySelectorAll("#wkrGrid .wkr-tile")].find(t => t.querySelector(".wkr-char").textContent === ${JSON.stringify(chars)})?.querySelector('.wkr-f[data-k="${k}"]')`;

let fake, srv, page;
test.before(async () => {
  if (skip) return;
  fake = await createFakeWanikani({ perPage: 4 }).start();   // 4 par page : la pagination passe par le serveur
  page = await launchChrome();
  await page.send("Network.setCookie", { name: "kk_session", value: sessionCookie(), url: "http://127.0.0.1/" });
  // js/wanikani.js (radicaux et mnémos) appelle WaniKani directement avec la clé : jamais le vrai pendant les tests.
  await page.send("Network.setBlockedURLs", { urls: ["*api.wanikani.com*"] });
});
test.after(async () => {
  if (skip) return;
  await page.close();
  if (srv) await srv.stop();
  await fake.stop();
});

// Répond aux cartes jusqu'à la fin de la séance. `choose(focus)` : réponse à taper (null = la bonne, STOP = arrêter).
// `onStep(state)` : appelé à chaque tour (vérifications). Entrée après une erreur affichée : on continue.
async function play(choose = () => null, onStep = () => {}) {
  for (let n = 0; n < 500; n++) {
    const st = await page.ev(STATE);
    if (st.playing) {
      const on = st.tiles.filter(Boolean);
      assert.ok(!(on.includes("大") && on.includes("大きい")), "un kanji et un mot qui le contient en même temps : " + on);
      assert.ok(!(on.includes("口") && on.includes("人口")), "un kanji et un mot qui le contient en même temps : " + on);
    }
    await onStep(st);
    if (st.done) return st;
    if (!st.focus) { await sleep(80); continue; }
    if (st.focus.bad) { await page.key("Enter"); await sleep(30); continue; }
    const answer = (await choose(st.focus)) ?? ANSWERS[st.focus.chars][st.focus.k];
    if (answer === STOP) return st;
    await page.type(answer);
    await page.key("Enter");
    await sleep(30);
  }
  const dom = await page.ev(`[...document.querySelectorAll("#wkrGrid .wkr-slot")].map(s => s.innerText.replace(/\\s+/g, " ")).join(" | ")
    + " || focus=" + document.activeElement.tagName + " " + (document.activeElement.placeholder || "") + " || " + document.getElementById("wkrCount").textContent`);
  throw new Error("séance sans fin : " + JSON.stringify(await page.ev(STATE)) + " " + dom);
}

const pendingCount = () => page.ev(`(JSON.parse(localStorage.getItem("kk-wkr-pending") || "[]")).length`);

// Accueil → écran des reviews → séance avec ces réglages.
async function startSession({ size = 4, goal = "9999", order = "level", gap = "3", how = "grid", what = "rev", lsize = "5" } = {}) {
  await page.ev(`(() => {
    if (!document.getElementById("wkrDone").classList.contains("hide")) document.getElementById("wkrHome2").click();
    if (document.getElementById("wkr").classList.contains("hide")) document.getElementById("wkrOpen").click();
    const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event("change")); };
    set("wkrWhat", "${what}"); set("wkrLsize", "${lsize}"); set("wkrHow", "${how}"); set("wkrSize", "${size}"); set("wkrGoal", "${goal}"); set("wkrOrder", "${order}"); set("wkrGap", "${gap}");
    document.getElementById("wkrGo").click();
  })()`);
  await page.waitFor(`!document.getElementById("${what === "les" ? "wkrLz" : how === "swipe" ? "wkrSw" : "wkrPlay"}").classList.contains("hide")`, "début de séance", 15000);
  if (how === "swipe" || what === "les") return;
  await watchSeals();
}
async function watchSeals() {
  // Chaque départ de carte pose un tampon (済 finie, ↻ à revoir) : on les note dans l'ordre.
  await page.ev(`window.__seals = []; new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => {
    if (n.classList && n.classList.contains("wkr-seal")) window.__seals.push(n.closest(".wkr-tile").querySelector(".wkr-char").textContent);
  }))).observe(document.getElementById("wkrGrid"), { childList: true, subtree: true })`);
}

// Chaque scénario a son serveur neuf (limite de 60 requêtes par minute remise à zéro, file d'attente vide :
// le localStorage dépend du port), la clé WaniKani dans les réglages du compte, et un faux WaniKani remis à zéro.
async function fresh(key = TOKEN) {
  if (srv) await srv.stop();
  fake.reset();
  srv = await startServer({ fakeUrl: fake.url });
  await setKey(srv.url, sessionCookie(), key);
  await page.goto(srv.url);
  await page.waitFor(`!document.getElementById("home").classList.contains("hide")`, "accueil");
  await page.waitFor(`!document.getElementById("wkrEntry").classList.contains("hide") && ${text("wkrEntryCount")} === "9 reviews disponibles · 4 leçons"`, "panneau WaniKani de l'accueil");
  fake.reset();
}

test("navigateur", { skip }, async t => {

  await t.test("séance complète envoyée : une review par item, lecture on/kun, faute de frappe", async () => {
    await fresh();
    let warned = false;
    await startSession({ size: 4 });
    await page.screenshot(path.join(SHOTS, "wkr-ordinateur.png"));
    const st = await play(async f => {
      if (f.chars === "山" && f.k === "r" && !warned) { warned = true; return "yama"; }   // lecture kun, WaniKani attend on
      if (f.chars === "山" && f.k === "r") {
        const note = await page.ev(`${field("山", "r")}.querySelector(".wkr-note").textContent`);
        assert.match(note, /Lecture juste, mais WaniKani attend la lecture on/);
      }
      if (f.chars === "川" && f.k === "m") return "rivr";   // une faute de frappe : accepté
      return null;
    });
    assert.ok(st.done);
    await page.waitFor(`${text("wkrDPend")}.startsWith("9 résultats enregistrés")`, "9 enregistrés (séance complète)");
    assert.equal(await page.ev(text("wkrDTitle")), "9 sur 9 du premier coup");
    assert.match(await page.ev(text("wkrDText")), /Plus rien à revoir/);
    assert.equal(fake.reviews.length, 9);
    assert.equal(new Set(fake.reviews.map(r => r.assignment_id)).size, 9);
    assert.ok(fake.reviews.every(r => r.incorrect_meaning_answers === 0 && r.incorrect_reading_answers === 0));
    assert.ok(fake.posts().every(p => p.headers.origin === undefined && p.headers.cookie === undefined));
    assert.ok(fake.requests.some(r => r.path === "assignments" && r.query.includes("page_after_id")), "pages suivantes demandées");
    assert.equal(await pendingCount(), 0);
    assert.deepEqual(page.errors, []);
  });

  await t.test("erreur : la carte part, revient plus loin avec « déjà bon ✓ », l'erreur compte", async () => {
    await fresh();
    // On rate le sens d'un des premiers kanji (s'il était le dernier, il reviendrait aussitôt : rien d'autre à montrer)
    // en tapant le sens d'un autre kanji : le récap doit montrer la confusion.
    let target = null, other = null, left = false, back = null, chip = null, sheet = null;
    await startSession({ size: 4, gap: "3" });
    await play(async f => {
      if (!target && f.k === "m" && KANJI.includes(f.chars) && await page.ev("window.__seals.length") < 2) {
        target = f.chars;
        other = KANJI.find(k => k !== target);
        return ANSWERS[other].m;
      }
      return null;
    }, async st => {
      // Bande « Dernières cartes » : la carte ratée y est, sa fiche montre tout (la carte est finie) ; Échap ferme la fiche
      // sans annuler de réponse.
      if (target && !chip && await page.ev(`!!document.querySelector("#wkrRecentList .wkr-chip-ko")`)) {
        const before = await page.ev(`document.getElementById("wkrRecentList").children.length`);
        chip = await page.ev(`(() => { const c = document.querySelector("#wkrRecentList .wkr-chip-ko"); c.click(); return c.textContent; })()`);
        await page.waitFor(`!document.getElementById("wkrSheet").classList.contains("hide")`, "fiche ouverte");
        sheet = await page.ev(text("wkrSheet"));
        await page.key("Escape");
        await page.waitFor(`document.getElementById("wkrSheet").classList.contains("hide")`, "fiche fermée");
        assert.equal(await page.ev(`document.getElementById("wkrRecentList").children.length`), before, "Échap n'a rien annulé");
      }
      if (!target || back) return;
      const seals = await page.ev("window.__seals");
      const gone = seals.indexOf(target);
      if (gone >= 0 && !st.tiles.includes(target)) left = true;
      if (left && st.tiles.includes(target)) {   // partie (tampon ↻), disparue, puis revenue
        back = await page.ev(`(() => { const i = ${field(target, "r")}.querySelector("input"); return { ph: i.placeholder, value: i.value, ro: i.readOnly }; })()`);
        back.passed = seals.length - gone - 1;   // cartes parties entre-temps
      }
    });
    assert.ok(back, "la carte ratée est revenue");
    assert.equal(chip, target + "✗ sensVoir");
    assert.match(sheet, new RegExp("Tu as répondu " + ANSWERS[other].m + " \\(sens\\)"));
    assert.match(sheet, new RegExp("Mnémo sens de " + target));
    assert.match(sheet, new RegExp("Mnémo lecture de " + target));
    assert.deepEqual({ ph: back.ph, value: back.value, ro: back.ro }, { ph: "Lecture : déjà bon ✓", value: "", ro: true });
    assert.ok(back.passed >= 3, "revenue après 3 autres cartes (" + back.passed + ")");
    const id = SUBJECTS.find(x => x.data.characters === target).id + 1000;
    assert.deepEqual(fake.reviews.find(r => r.assignment_id === id), { assignment_id: id, incorrect_meaning_answers: 1, incorrect_reading_answers: 0 });
    assert.equal(await page.ev(text("wkrDTitle")), "8 sur 9 du premier coup");
    // Réussite par question comme WaniKani (8 items à deux champs + 1 radical = 17, une fausse), sans faute par item.
    assert.match(await page.ev(text("wkrDStats")), /Réussite94 %Sans faute89 %/);
    const typed = ANSWERS[other].m;
    await page.waitFor(`${text("wkrRecap")}.includes("Confusion probable avec ${other}")`, "confusion détectée");
    assert.match(await page.ev(text("wkrRecap")), new RegExp("Tu as répondu " + typed));
    assert.deepEqual(page.errors, []);
  });

  await t.test("Échap avant et après le départ de la carte, et au doigt : l'erreur annulée n'est pas envoyée", async () => {
    await fresh();
    await startSession({ size: 4, order: "mix" });
    const wrong = "pe";   // ぺ : du kana, mais pas la bonne lecture
    const tileAt = slot => page.ev(`${STATE}.tiles[${slot}]`);
    const answerFocused = async txt => { await page.type(txt); await page.key("Enter"); await sleep(40); };
    // Avance jusqu'au champ « sens » d'une carte à deux champs.
    const toTwoFieldMeaning = () => play(f => f.two && f.k === "m" ? STOP : null);

    // 1) Échap avant le départ : la carte reste, la lecture est à refaire, aucune erreur comptée.
    let f = (await toTwoFieldMeaning()).focus;
    await answerFocused(ANSWERS[f.chars].m);
    await answerFocused(wrong);          // affichée en rouge
    await page.key("Enter");             // continuer : la carte part dans 300 ms
    await page.key("Escape");
    await sleep(450);
    assert.equal(await tileAt(f.slot), f.chars);
    let r = await page.ev(`(() => { const x = ${field(f.chars, "r")}; return { cls: x.className, note: x.querySelector(".wkr-note").textContent,
      seal: !!x.closest(".wkr-tile").querySelector(".wkr-seal"), focused: document.activeElement === x.querySelector("input") }; })()`);
    assert.deepEqual(r, { cls: "wkr-f", note: "Annulé, retape", seal: false, focused: true });
    await answerFocused(ANSWERS[f.chars].r);

    // 2) Échap après le départ : la carte remplacée revient à sa place, la remplaçante retourne dans la file.
    f = (await toTwoFieldMeaning()).focus;
    await answerFocused(ANSWERS[f.chars].m);
    await answerFocused(wrong);
    await page.key("Enter");
    await sleep(600);
    assert.notEqual(await tileAt(f.slot), f.chars, "la carte est partie");
    await page.key("Escape");
    await sleep(100);
    assert.equal(await tileAt(f.slot), f.chars, "la carte est revenue");
    r = await page.ev(`${field(f.chars, "r")}.className`);
    assert.equal(r, "wkr-f");
    await answerFocused(ANSWERS[f.chars].r);

    // 3) Au doigt : toucher la réponse rouge l'annule.
    f = (await toTwoFieldMeaning()).focus;
    const rateBefore = await page.ev(text("wkrLive"));
    await answerFocused("nothing like it");
    // Pas de verdict tant que la lecture n'est pas répondue : ni couleur, ni bonne réponse, ni réussite qui bouge.
    assert.deepEqual(await page.ev(`(() => { const x = ${field(f.chars, "m")}; return { cls: x.className, note: x.querySelector(".wkr-note").textContent }; })()`),
      { cls: "wkr-f wkr-held", note: "" });
    assert.equal((await page.ev(text("wkrLive"))).match(/Réussite[^T]*/)[0], rateBefore.match(/Réussite[^T]*/)[0]);
    await answerFocused(ANSWERS[f.chars].r);
    assert.equal(await page.ev(`${field(f.chars, "m")}.className`), "wkr-f wkr-bad");
    assert.equal(await page.ev(`${field(f.chars, "r")}.className`), "wkr-f wkr-ok");
    await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await page.tap(`#wkrGrid .wkr-slot:nth-child(${f.slot + 1}) .wkr-f[data-k="m"] input`);
    await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await sleep(50);
    assert.equal(await page.ev(`${field(f.chars, "m")}.className`), "wkr-f");
    assert.equal(await page.ev(`${field(f.chars, "m")}.querySelector(".wkr-note").textContent`), "Annulé, retape");
    await answerFocused(ANSWERS[f.chars].m);

    // 4) Faute de frappe sur le sens, lecture juste tapée ensuite : Échap annule le sens (la réponse fausse).
    f = (await toTwoFieldMeaning()).focus;
    await answerFocused("nothing like it");
    await answerFocused(ANSWERS[f.chars].r);
    assert.equal(await page.ev(`${field(f.chars, "m")}.className`), "wkr-f wkr-bad");
    await page.key("Escape");
    await sleep(50);
    assert.deepEqual(await page.ev(`(() => { const m = ${field(f.chars, "m")}, r = ${field(f.chars, "r")};
      return { m: m.className, note: m.querySelector(".wkr-note").textContent, r: r.className, focused: document.activeElement === m.querySelector("input") }; })()`),
      { m: "wkr-f", note: "Annulé, retape", r: "wkr-f wkr-ok", focused: true });
    await answerFocused(ANSWERS[f.chars].m);

    await play();
    assert.equal(await page.ev(text("wkrDTitle")), "9 sur 9 du premier coup", "les erreurs annulées ne comptent pas, chaque item vu une fois");
    assert.match(await page.ev(text("wkrDStats")), /Erreurs0/);
    await page.waitFor(`${text("wkrDPend")}.startsWith("9 résultats enregistrés")`, "9 enregistrés");
    assert.equal(fake.reviews.length, 9);
    assert.ok(fake.reviews.every(r => r.incorrect_meaning_answers === 0 && r.incorrect_reading_answers === 0), "erreurs annulées : rien envoyé pour elles");
    assert.deepEqual(page.errors, []);
  });

  await t.test("erreurs d'envoi : 403, 422 (refusé / déjà fait), réponse perdue, 429", async () => {
    await fresh();
    let dropped = null;
    const soon = () => String(Math.ceil(Date.now() / 1000) + 1);
    fake.script.push(
      { method: "POST", path: "reviews", status: 403, body: { error: "Forbidden", code: 403 } },
      { method: "POST", path: "reviews", status: 422, body: { error: "Strange reason from WaniKani", code: 422 } },
      { method: "POST", path: "reviews", status: 422, body: { error: "Unprocessable", code: 422 },
        run: (f, body) => { f.assignments.get(JSON.parse(body).review.assignment_id).data.available_at = new Date(Date.now() + 864e5).toISOString(); } },
      { method: "POST", path: "reviews", dropAfter: true, run: (f, body) => { dropped = JSON.parse(body).review.assignment_id; } },
    );
    let checked403 = false;
    await startSession({ size: 4 });
    await play(undefined, async () => {
      if (checked403 || !fake.posts().length) return;
      await page.waitFor(`${text("wkrMode")}.includes("envoi bloqué")`, "envoi bloqué après le 403");
      assert.match(await page.ev(text("wkrDPend")), /reviews:create/);
      // …et en clair au-dessus des cartes, pendant la séance.
      assert.equal(await page.ev(`document.getElementById("wkrPlayErr").classList.contains("hide")`), false);
      assert.match(await page.ev(text("wkrPlayErr")), /^Envoi bloqué .*reviews:create/);
      checked403 = true;
      // Une fois la réponse perdue passée, trois 429 de suite (le serveur réessaie deux fois puis transmet).
      fake.script.push(...[0, 1, 2].map(() => ({ method: "POST", path: "reviews", status: 429, body: { error: "Too Many Requests" },
        headers: () => ({ "RateLimit-Remaining": "0", "RateLimit-Reset": soon() }) })));
    });
    // Ce qui attend encore (bloqué par le 429) : « Renvoyer ».
    for (let i = 0; i < 20 && await pendingCount(); i++) {
      await page.ev(`(() => { const b = document.getElementById("wkrRetry"); if (!b.classList.contains("hide")) b.click(); })()`);
      await sleep(1000);
    }
    if (await pendingCount()) console.log("DIAG", await page.ev(`localStorage.getItem("kk-wkr-pending")`), await page.ev(text("wkrDPend")),
      JSON.stringify(fake.posts().map(p => p.body)), JSON.stringify(fake.script));
    assert.equal(await pendingCount(), 0, "plus rien en attente");
    const ids = fake.reviews.map(r => r.assignment_id);
    assert.equal(new Set(ids).size, ids.length, "jamais deux reviews pour un item");
    assert.equal(ids.length, 7, "9 items − 1 refusé − 1 déjà fait ailleurs");
    assert.ok(dropped && ids.includes(dropped), "la review dont la réponse s'est perdue est enregistrée");
    assert.equal(fake.posts().filter(p => JSON.parse(p.body).review.assignment_id === dropped).length, 1, "et pas renvoyée : l'assignment a été relu");
    assert.ok(fake.requests.some(r => r.method === "GET" && r.path === "assignments/" + dropped));
    await page.waitFor(`${text("wkrDRefused")}.includes("« Strange reason from WaniKani »")`, "motif exact du refus");
    const pend = await page.ev(text("wkrDPend"));
    // Côté appli : 6 envois confirmés ; « déjà faits » : celui fait ailleurs et celui dont la réponse s'est perdue.
    assert.match(pend, /^6 résultats enregistrés/);
    assert.equal((pend.match(/prochaine review/g) || []).length, 2, pend);
    assert.match(await page.ev(text("wkrQueue")), /refusés : 1/);
    assert.deepEqual(page.errors, []);
  });

  await t.test("clé sans reviews:create : dit dès l'ouverture de l'écran, pas de séance, la démo marche", async () => {
    await fresh(TOKEN_READ_ONLY);
    await page.ev(`document.getElementById("wkrOpen").click()`);
    await page.waitFor(`${text("wkrSendCheck")}.includes("reviews:create")`, "message dès l'ouverture");
    await page.ev(`document.getElementById("wkrGo").click()`);
    await page.waitFor(`!document.getElementById("wkrErr").classList.contains("hide")`, "refus de démarrer");
    assert.match(await page.ev(text("wkrErr")), /il lui manque la permission reviews:create/);
    assert.equal(await page.ev(`document.getElementById("wkrPlay").classList.contains("hide")`), true, "pas de séance");
    assert.equal(fake.posts().length, 0, "aucune vraie review tentée");
    assert.ok(fake.probes().length >= 1);
    await page.ev(`document.getElementById("wkrDemo").click()`);
    await page.waitFor(`!document.getElementById("wkrPlay").classList.contains("hide")`, "démo");
    assert.equal(await page.ev(text("wkrMode")), "Démo : rien n'est envoyé");
    await page.ev(`document.getElementById("wkrQuit").click()`);
    assert.deepEqual(page.errors, []);
  });

  await t.test("résultat non transmis : gardé, survit au rechargement, envoyé ensuite", async () => {
    await fresh();
    await page.ev(`localStorage.removeItem("kk-wkr-refused")`);
    for (let i = 0; i < 30; i++) fake.script.push({ method: "POST", path: "reviews", status: 401, body: { error: "Unauthorized. Nice try.", code: 401 } });
    await startSession({ size: 4 });
    await play(() => fake.posts().length ? STOP : null);
    await page.waitFor(`${text("wkrMode")}.includes("envoi bloqué")`, "envoi bloqué");
    assert.equal(await pendingCount(), 1);
    await page.ev(`document.getElementById("wkrQuit").click()`);
    assert.match(await page.ev(text("wkrQueue")), /en attente : 1.*WaniKani refuse ta clé/);
    assert.match(await page.ev(text("wkrPlayErr")), /WaniKani refuse ta clé/);
    assert.equal(await page.ev(`document.getElementById("wkrSendNow").classList.contains("hide")`), false);

    fake.script = [];
    await page.reload();
    await page.waitFor(`!document.getElementById("home").classList.contains("hide")`, "accueil après rechargement");
    for (let i = 0; i < 50 && await pendingCount(); i++) await sleep(100);
    assert.equal(await pendingCount(), 0);
    assert.equal(fake.reviews.length, 1);
    assert.deepEqual(page.errors, []);
  });

  await t.test("en glissant : une carte sens, une carte lecture, fautes comptées à part, ↶, fiche sans ce qui n'est pas passé", async () => {
    await fresh();
    await startSession({ how: "swipe", gap: "3" });
    const CARD = `(() => {
      if (!document.getElementById("wkrDone").classList.contains("hide")) return { done: true };
      const c = document.querySelector("#wkrSwStack .wkr-sw-card[data-k]:not(.wkr-sw-out-r):not(.wkr-sw-out-l)");
      return c ? { chars: c.dataset.chars, k: c.dataset.k, shown: c.classList.contains("wkr-sw-shown") } : {};
    })()`;
    const CUR = `#wkrSwStack .wkr-sw-card[data-k]:not(.wkr-sw-out-r):not(.wkr-sw-out-l)`;
    const seen = [], two = c => "r" in ANSWERS[c];
    let target = null, undone = false, dragged = false, sheet = null;
    for (let n = 0; n < 200; n++) {
      const c = await page.ev(CARD);
      if (c.done) break;
      if (!c.chars) { await sleep(60); continue; }
      if (!c.shown) {
        if (!seen.length) await page.tap(CUR); else await page.key(" ");   // toucher, ou Espace
        await sleep(40);
        assert.equal((await page.ev(CARD)).shown, true, "carte retournée");
        seen.push(c.chars + "/" + c.k);
        continue;
      }
      // Fiche d'une carte sens dont la lecture n'est pas encore passée : la lecture y est cachée.
      if (!sheet && c.k === "m" && two(c.chars) && !seen.includes(c.chars + "/r")) {
        await page.key("ArrowUp");
        await page.waitFor(`!document.getElementById("wkrSheet").classList.contains("hide")`, "fiche ouverte");
        sheet = { chars: c.chars, text: await page.ev(text("wkrSheet")) };
        await page.key("Escape");
        await page.waitFor(`document.getElementById("wkrSheet").classList.contains("hide")`, "fiche fermée");
        continue;
      }
      if (!target && c.k === "m" && two(c.chars)) { target = c.chars; await page.key("ArrowLeft"); await sleep(260); continue; }
      if (target && !undone) {   // ↶ (Échap) : le « bon » n'a jamais eu lieu, la même carte revient retournée
        await page.key("ArrowRight");
        await sleep(260);
        await page.key("Escape");
        await sleep(40);
        assert.deepEqual(await page.ev(CARD), c, "↶ ramène la même carte");
        undone = true;
      }
      if (undone && !dragged) { await page.drag(CUR, 160, 10); dragged = true; await sleep(260); continue; }
      await page.key("ArrowRight");
      await sleep(260);
    }
    await page.waitFor(`!document.getElementById("wkrDone").classList.contains("hide")`, "fin de séance");
    assert.ok(target && undone && dragged && sheet, JSON.stringify({ target, undone, dragged, sheet: !!sheet }));

    // Chaque question a eu sa carte ; jamais deux cartes du même item à la suite tant qu'il y a le choix.
    for (const c of Object.keys(ANSWERS)) for (const k of Object.keys(ANSWERS[c])) assert.ok(seen.includes(c + "/" + k), "carte " + c + "/" + k);
    const items = seen.map(x => x.split("/")[0]);
    assert.ok(items.slice(0, 8).every((x, i) => !i || x !== items[i - 1]), "deux cartes du même item à la suite : " + items.join(" "));

    assert.match(sheet.text, /Mnémo sens de|Mnémo du mot/);
    assert.doesNotMatch(sheet.text, /Mnémo lecture de|Lecture du mot/);
    assert.match(sheet.text, /Les lectures et leur moyen mnémotechnique : visibles une fois la carte lecture passée/);

    assert.equal(await page.ev(text("wkrDTitle")), "8 sur 9 du premier coup");
    await page.waitFor(`${text("wkrDPend")}.startsWith("9 résultats enregistrés")`, "9 enregistrés");
    const id = SUBJECTS.find(x => x.data.characters === target).id + 1000;
    for (const r of fake.reviews) {
      const want = r.assignment_id === id ? [1, 0] : [0, 0];
      assert.deepEqual([r.incorrect_meaning_answers, r.incorrect_reading_answers], want, "review de " + r.assignment_id);
    }
    assert.equal(fake.reviews.length, 9);
    assert.match(await page.ev(text("wkrRecap")), /Raté : le sens/);
    assert.deepEqual(page.errors, []);
  });

  await t.test("départ par étapes : mode, combien, ordre, puis « comme la dernière fois »", async () => {
    await fresh();
    await page.ev(`localStorage.removeItem("kk-wkr-options")`);
    await page.reload();
    await page.waitFor(`!document.getElementById("wkrEntry").classList.contains("hide")`, "accueil");
    await page.ev(`document.getElementById("wkrOpen").click()`);
    const vis = st => `!document.querySelector('#wkrStart [data-step="${st}"]').hidden`;
    const pick = (id, v) => page.ev(`document.querySelector('[data-for="${id}"] [data-v="${v}"]').click()`);
    assert.equal(await page.ev(vis("what")), true, "première fois : les étapes");
    assert.equal(await page.ev(`document.getElementById("wkrSteps").classList.contains("hide")`), false);
    assert.match(await page.ev(text("wkrWhatRev")) + "/" + await page.ev(text("wkrWhatLes")), /^9\/4$/);
    await pick("wkrWhat", "rev");
    assert.equal(await page.ev(vis("how")), true);
    assert.equal(await page.ev(text("wkrPrev")), "← Quoi");
    await pick("wkrHow", "swipe");
    assert.equal(await page.ev(vis("goal")), true);
    await pick("wkrGoal", "10");
    assert.equal(await page.ev(vis("order")), true);
    await pick("wkrOrder", "mix");   // dernière étape : la séance commence
    await page.waitFor(`!document.getElementById("wkrSw").classList.contains("hide")`, "séance en glissant", 15000);
    await page.ev(`document.getElementById("wkrSwQuit").click()`);
    assert.equal(await page.ev(vis("sum")), true, "ensuite : le résumé");
    assert.equal(await page.ev(text("wkrQSum")), "On reprend comme la dernière fois ?");
    assert.deepEqual(await page.ev(`["wkrSumWhat", "wkrSumHow", "wkrSumGoal", "wkrSumOrder"].map(i => document.getElementById(i).textContent)`), ["🔁 Reviews", "👆 En glissant", "10", "Au hasard"]);
    assert.equal(await page.ev(`document.getElementById("wkrSumLsizeRow").classList.contains("hide")`), true, "nombre de leçons : seulement pour les leçons");
    assert.equal(await page.ev(`document.getElementById("wkrSumSizeRow").classList.contains("hide")`), true, "cartes à l'écran : seulement au clavier");
    await page.ev(`document.querySelector('[data-edit="goal"]').click()`);
    assert.equal(await page.ev(vis("goal")), true);
    assert.equal(await page.ev(text("wkrPrev")), "← Résumé");
    await pick("wkrGoal", "20");
    assert.equal(await page.ev(vis("sum")), true, "un réglage changé : retour au résumé");
    assert.equal(await page.ev(text("wkrSumGoal")), "20");
    assert.equal(fake.reviews.length, 0);
    assert.deepEqual(page.errors, []);
  });

  await t.test("leçons au clavier : fiches complètes, quiz, chaque item réussi est commencé, l'erreur ne compte pas", async () => {
    await fresh();
    await startSession({ what: "les", lsize: "3", how: "grid", size: "4" });
    const card = () => page.ev(`({ n: ${text("wkrLzN")}, chars: document.getElementById("wkrLzCard").dataset.chars, text: ${text("wkrLzCard")} })`);
    let c = await card();
    assert.deepEqual([c.n, c.chars], ["Leçon 1 / 3", "丶"], "dans l'ordre de WaniKani : le radical d'abord");
    assert.match(c.text, /Drop/);
    assert.match(c.text, /Mnémo du radical 丶/);
    await page.screenshot(path.join(SHOTS, "wkr-lecon.png"));
    await page.key("ArrowRight");
    await page.waitFor(`document.getElementById("wkrLzCard").dataset.chars === "木"`, "deuxième leçon");
    c = await card();
    assert.match(c.text, /Mnémo sens de 木/, "tout est visible");
    assert.match(c.text, /Mnémo lecture de 木/);
    assert.match(c.text, /もく/);
    await page.drag("#wkrLzCard", -160, 5);   // glisser à gauche : la suivante
    await page.waitFor(`document.getElementById("wkrLzCard").dataset.chars === "水"`, "glisser à gauche");
    await page.key("ArrowLeft");
    await page.waitFor(`document.getElementById("wkrLzCard").dataset.chars === "木"`, "← revient");
    await page.ev(`document.getElementById("wkrLzNext").click()`);
    assert.equal(await page.ev(text("wkrLzNext")), "Au quiz →");
    await page.ev(`document.getElementById("wkrLzNext").click()`);
    await page.waitFor(`!document.getElementById("wkrReady").classList.contains("hide")`, "prêt pour le quiz");
    assert.equal(await page.ev(text("wkrReadyRow")), "丶木水");
    assert.match(await page.ev(text("wkrReadySub")), /au clavier/);
    assert.equal(fake.starts.length, 0, "rien n'est commencé avant le quiz");
    await page.ev(`document.getElementById("wkrQuizGo").click()`);
    await page.waitFor(`!document.getElementById("wkrPlay").classList.contains("hide")`, "quiz au clavier");
    await watchSeals();
    let missedOnce = false;
    await play(f => {
      if (f.chars === "水" && f.k === "m" && !missedOnce) { missedOnce = true; return "fire"; }
      return LESSON_ANSWERS[f.chars][f.k];
    });
    assert.ok(missedOnce);
    await page.waitFor(`${text("wkrDPend")}.startsWith("3 leçons commencées")`, "3 leçons commencées");
    assert.equal(await page.ev(text("wkrDTitle")), "3 leçons apprises · 2 du premier coup");
    assert.match(await page.ev(text("wkrDText")), /Il reste 1 leçon\./);
    const ids = ["丶", "木", "水"].map(ch => LESSONS.find(x => x.data.characters === ch).id + 1000);
    assert.deepEqual(fake.starts.slice().sort(), ids.slice().sort());
    assert.ok(ids.every(id => fake.assignments.get(id).data.srs_stage === 1));
    assert.equal(fake.reviews.length, 0, "pas de review pour une leçon");
    assert.ok(fake.requests.filter(r => r.method === "PUT").every(r => r.headers.origin === undefined && r.headers.cookie === undefined && r.body === "{}"));
    assert.equal(await pendingCount(), 0);
    // Leçons suivantes : la dernière (un mot).
    assert.equal(await page.ev(text("wkrNext")), "Leçons suivantes");
    await page.ev(`document.getElementById("wkrNext").click()`);
    await page.waitFor(`!document.getElementById("wkrLz").classList.contains("hide")`, "leçons suivantes");
    assert.deepEqual([await page.ev(text("wkrLzN")), await page.ev(`document.getElementById("wkrLzCard").dataset.chars`)], ["Leçon 1 / 1", "木曜日"]);
    await page.ev(`document.getElementById("wkrLzQuit").click()`);
    assert.equal(fake.starts.length, 3);
    assert.deepEqual(page.errors, []);
  });

  await t.test("leçons en glissant, et clé sans assignments:start : dit avant, rien n'est commencé", async () => {
    await fresh();
    await startSession({ what: "les", lsize: "3", how: "swipe" });
    for (let i = 0; i < 3; i++) await page.key("ArrowRight");
    await page.waitFor(`!document.getElementById("wkrReady").classList.contains("hide")`, "prêt pour le quiz");
    assert.match(await page.ev(text("wkrReadySub")), /en glissant/);
    await page.ev(`document.getElementById("wkrQuizGo").click()`);
    await page.waitFor(`!document.getElementById("wkrSw").classList.contains("hide")`, "quiz en glissant");
    for (let n = 0; n < 40 && await page.ev(`document.getElementById("wkrDone").classList.contains("hide")`); n++) {
      await page.key(" ");
      await sleep(40);
      await page.key("ArrowRight");
      await sleep(260);
    }
    await page.waitFor(`${text("wkrDPend")}.startsWith("3 leçons commencées")`, "3 leçons commencées");
    assert.equal(fake.starts.length, 3);
    await page.ev(`document.getElementById("wkrHome2").click()`);

    await fresh(TOKEN_NO_START);
    await page.ev(`document.getElementById("wkrOpen").click()`);
    await page.ev(`(() => { const e = document.getElementById("wkrWhat"); e.value = "les"; e.dispatchEvent(new Event("change")); })()`);
    await page.ev(`document.getElementById("wkrGo").click()`);
    await page.waitFor(`!document.getElementById("wkrErr").classList.contains("hide")`, "refus de démarrer");
    assert.match(await page.ev(text("wkrErr")), /il lui manque la permission assignments:start/);
    assert.equal(await page.ev(`document.getElementById("wkrLz").classList.contains("hide")`), true, "pas de leçon");
    assert.equal(fake.starts.length, 0);
    assert.ok(fake.probes().some(r => r.method === "PUT"), "permission vérifiée");
    assert.deepEqual(page.errors, []);
  });

  await t.test("son : la prononciation des mots part toute seule, 🔊 pour réécouter, « Muet » retenu", async () => {
    await fresh();
    // Faux lecteur : on note ce qui est joué (le vrai irait chercher les fichiers chez WaniKani).
    await page.ev(`window.__played = []; window.Audio = function (u) { return { play() { window.__played.push(u); return Promise.resolve(); }, pause() {} }; }`);
    const played = () => page.ev(`window.__played.map(u => u.replace(${JSON.stringify(AUDIO)}, ""))`);
    await startSession({ size: 4, order: "near" });
    await play();
    let p = await played();
    assert.equal(p.length, 2, "une fois par mot, à la lecture : " + p);
    assert.deepEqual(p.map(x => x.split("-")[0]).sort(), ["201", "202"]);
    assert.ok(p.every(x => x.endsWith(".mp3")), "mp3 d'abord");
    assert.notEqual(p[0].split("-")[1], p[1].split("-")[1], "voix en alternance");

    // Leçon d'un mot : le son part à l'arrivée sur sa fiche ; « Muet » coupe, 🔊 marche quand même.
    await startSession({ what: "les", lsize: "5" });
    assert.equal(await page.ev(`document.querySelector("#wkrLz .wkr-mute").hidden`), false);
    for (let i = 0; i < 3; i++) await page.key("ArrowRight");
    await page.waitFor(`document.getElementById("wkrLzCard").dataset.chars === "木曜日"`, "leçon du mot");
    p = await played();
    assert.match(p[p.length - 1], /^203-/);
    assert.ok(await page.ev(`!!document.querySelector("#wkrLzCard .wkr-sheet-big .wkr-snd")`), "🔊 aussi dans la section Lecture");
    await page.ev(`document.querySelector("#wkrLz .wkr-mute").click()`);
    assert.equal(await page.ev(`document.querySelector("#wkrLz .wkr-mute").getAttribute("aria-pressed")`), "true");
    assert.equal(await page.ev(`localStorage.getItem("kk-wkr-sound")`), "false");
    await page.key("ArrowLeft");
    await page.key("ArrowRight");
    assert.equal((await played()).length, p.length, "muet : rien ne part tout seul");
    await page.ev(`document.querySelector("#wkrLzCard .wkr-lz-r .wkr-snd").click()`);
    assert.equal((await played()).length, p.length + 1, "🔊 joue même en muet");
    await page.ev(`document.querySelector("#wkrLz .wkr-mute").click()`);   // remis pour la suite
    await page.ev(`document.getElementById("wkrLzQuit").click()`);
    assert.equal(fake.starts.length, 0);
    assert.deepEqual(page.errors, []);
  });

  await t.test("pas de clé : message clair, démo, téléphone 375 px, l'écriture des kanji marche", async () => {
    const off = await startServer({ fakeUrl: fake.url });
    try {
      fake.reset();
      await page.goto(off.url);
      await page.waitFor(`!document.getElementById("home").classList.contains("hide")`, "accueil");
      await sleep(300);
      assert.equal(await page.ev(`document.getElementById("wkrEntry").classList.contains("hide")`), true, "pas de panneau sur l'accueil");
      await page.ev(`document.getElementById("menuWkr").click()`);
      await page.waitFor(`!document.getElementById("wkrOff").classList.contains("hide")`, "message « désactivé »");
      assert.match(await page.ev(text("wkrOff")), /Réglages → WaniKani/);
      assert.equal(await page.ev(`document.getElementById("wkrGo").disabled`), true);

      await page.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 2, mobile: true });
      await page.ev(`document.getElementById("wkrSize").value = "6"; document.getElementById("wkrDemo").click()`);
      await page.waitFor(`!document.getElementById("wkrPlay").classList.contains("hide")`, "démo");
      assert.equal(await page.ev(text("wkrMode")), "Démo : rien n'est envoyé");
      assert.equal(await page.ev(`document.querySelectorAll("#wkrGrid .wkr-tile").length`), 6);
      await sleep(300);
      const width = await page.ev(`({ page: document.documentElement.scrollWidth, tile: document.querySelector(".wkr-tile").getBoundingClientRect().width,
        input: document.querySelector(".wkr-f input").getBoundingClientRect().width })`);
      assert.ok(width.page <= 375, "rien ne dépasse en largeur : " + width.page);
      assert.ok(width.tile > 140 && width.input > 110, "cartes utilisables : " + JSON.stringify(width));
      await page.screenshot(path.join(SHOTS, "wkr-telephone.png"));
      // Démo : 招 « beckon » tapé pour 沼 → confusion montrée en fin de séance.
      await page.ev(`document.getElementById("wkrQuit").click()`);
      await page.send("Emulation.clearDeviceMetricsOverride");
      assert.equal(fake.requests.length, 0, "la démo n'appelle pas WaniKani");

      // Écriture des kanji : Entrée et Échap y gardent leur rôle.
      await page.ev(`document.getElementById("wkrBack").click()`);
      await page.ev(`document.getElementById("learnBtn").click()`);
      await page.waitFor(`!document.getElementById("session").classList.contains("hide")`, "séance d'écriture");
      assert.ok(await page.ev(`!!document.getElementById("cv")`));
      await page.ev(`document.activeElement.blur()`);
      await page.key("Escape");
      await page.key("Enter");
      await page.waitFor(`!document.getElementById("grade").classList.contains("hide") || !document.getElementById("nextrow").classList.contains("hide")`, "Entrée = Vérifier en séance d'écriture");
      assert.deepEqual(page.errors, []);
    } finally { await off.stop(); }
  });

  await t.test("kanji similaires : confusion après un raté, dans une review, côte à côte, quiz", async () => {
    await fresh();
    const click = id => page.ev(`document.getElementById("${id}").click()`);
    const body = () => page.ev(text("similarBody"));
    await page.ev("localStorage.removeItem('kanji-confusions-v1')");
    await click("openSimilar");
    assert.match(await body(), /Rien pour l’instant/);
    await click("similarBack");

    // Toutes les questions de tous les groupes : la bonne réponse est proposée, et elle n'est pas écrite dans la question.
    const bad = await page.ev(`KANJI.map(r => r[0]).filter(c => similarOf(c).length).flatMap(c => similarQuestions({ chars: [c, ...similarOf(c)].slice(0, GROUP_MAX) }))
      .filter(q => !q.chars.includes(q.answer) || q.chars.length < 2 || q.chars.some(c => q.text.includes(c))).length`);
    assert.equal(bad, 0);

    // Écriture : 待 raté, confondu avec 持 ; toucher deux fois annule.
    await page.ev("progress = { '待': [1, 0, 1, 0], '持': [1, 4e12, 1, 0], '土': [1, 4e12, 1, 3], '士': [1, 4e12, 1, 0] }; saveProgress(); startSession('review'); reveal(); judge(false)");
    const chip = `[...document.querySelectorAll("#verdict .sim-ask button")].find(b => b.textContent === "持")`;
    await page.screenshot(path.join(SHOTS, "sim-rate.png"));
    await page.ev(chip + ".click()");
    assert.equal(await page.ev("confusions['待持'.split('').sort().join('')][0]"), 1);
    await page.ev(chip + ".click()");
    assert.equal(await page.ev("confusedGroups().length"), 0);
    await page.ev(chip + ".click()");
    await page.ev("next()");
    assert.equal(await page.ev(text("verdict")), "");
    await click("quit");
    await click("again");

    await click("openSimilar");
    assert.match(await body(), /待 持 侍|持 待 侍/);
    assert.match(await body(), /土 士/);
    await page.screenshot(path.join(SHOTS, "sim-liste.png"));
    await page.ev(`document.querySelector(".sim-row").click()`);
    assert.deepEqual((await page.ev(`[...document.querySelectorAll(".sim-part.diff b")].map(b => b.textContent)`)).sort(), ["人", "彳", "手"].sort());
    await page.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 2, mobile: true });
    await click("simTrace");
    await page.drag(".sim-square", 20, 20);
    assert.equal(await page.ev(`document.querySelectorAll(".sim-square polyline").length`), 1);
    await sleep(100);
    await page.screenshot(path.join(SHOTS, "sim-cote.png"));
    assert.ok(await page.ev("document.documentElement.scrollWidth") <= 375, "rien ne dépasse en largeur");

    // Quiz : une erreur compte comme confusion et la question revient.
    await click("simTest");
    const total = await page.ev("similarQuiz.total"), before = await page.ev("JSON.stringify(progress)");
    assert.ok(total >= 4, "questions : " + total);
    await page.ev("answerSimilar(similarQuiz.current.chars.find(c => c !== similarQuiz.current.answer))");
    await page.screenshot(path.join(SHOTS, "sim-quiz.png"));
    assert.ok(await page.ev("Object.values(confusions).reduce((n, c) => n + c[0], 0)") === 2);
    await page.key("Enter");
    for (let i = 0; i < 20 && await page.ev("!!similarQuiz"); i++) {
      await page.ev("answerSimilar(similarQuiz.current.answer)");
      await sleep(650);
    }
    assert.match(await body(), new RegExp((total - 1) + " / " + total));
    assert.equal(await page.ev("JSON.stringify(progress)"), before, "le quiz ne touche pas aux révisions");
    await page.send("Emulation.clearDeviceMetricsOverride");

    // « Je ne confonds plus » : retiré, et le serveur l'a aussi.
    await click("simDone");
    await page.ev("Object.keys(confusions).forEach(k => countConfusion(...k, null)); showSimilarList(); push()");
    assert.match(await body(), /Rien pour l’instant/);
    await click("similarBack");

    // Review WaniKani : 日 pris pour 口 (kanji proches), la confusion est retenue.
    await startSession({ size: 4 });
    let once = false;
    await play(f => f.chars === "日" && f.k === "m" && !once ? (once = true, "mouth") : null);
    await page.waitFor("(confusions['口日'] || [0])[0] === 1", "confusion de la review retenue");
    await page.ev("push()");
    assert.deepEqual(page.errors, []);
  });

  await t.test("leçons : écrire les mots, modèle des kanji nouveaux, ajout aux révisions, raté qui revient", async () => {
    await fresh();
    const click = id => page.ev(`document.getElementById("${id}").click()`);
    const tag = () => page.ev(text("wkrWriteTag"));
    const strokes = () => page.ev("writing.strokes.length");
    await page.ev("markKnown('木'); progress");
    await startSession({ what: "les", lsize: "5" });
    for (let i = 0; i < 4; i++) await click("wkrLzNext");
    await page.waitFor(`!document.getElementById("wkrWriteOffer").classList.contains("hide")`, "écriture proposée");
    assert.match(await page.ev(text("wkrWriteList")), /木曜日曜 日 : nouveaux/);
    await page.screenshot(path.join(SHOTS, "mots-depart.png"));
    const before = await page.ev("JSON.stringify(progress)");
    await click("wkrWriteStart");
    assert.match(await tag(), /曜 et 日 sont nouveaux/);
    assert.equal(await page.ev(`[...document.querySelectorAll(".write-cell")].map(c => c.innerHTML ? 1 : 0).join("")`), "011", "pas de modèle pour 木, déjà connu");
    // Un trait de la 1re à la 2e case : une seule surface ; il compte pour la case où il commence.
    const box = await page.ev(`(() => { const r = document.getElementById("wkrWriteInk").getBoundingClientRect(); return { x: r.x, y: r.y, s: writing.size, cols: writing.cols }; })()`);
    assert.equal(box.cols, 3, "le mot sur une ligne");
    const draw = async (x1, y1, x2, y2) => {
      const at = (type, x, y) => page.send("Input.dispatchMouseEvent", { type, x: box.x + x * box.s, y: box.y + y * box.s, button: "left", buttons: 1, clickCount: 1 });
      await at("mousePressed", x1, y1);
      for (let i = 1; i <= 5; i++) await at("mouseMoved", x1 + (x2 - x1) * i / 5, y1 + (y2 - y1) * i / 5);
      await at("mouseReleased", x2, y2);
    };
    await draw(1.2, .3, 1.5, .3);
    assert.equal(await strokes(), 1);
    await page.screenshot(path.join(SHOTS, "mots-modele.png"));
    assert.equal(await page.ev("JSON.stringify(progress)"), before, "montrer un kanji ne l'ajoute pas");
    await page.ev(`document.querySelector("#wkrWriteAdd button").click()`);
    assert.ok(await page.ev("!!progress['曜'] && !progress['日']"), "ajouté seulement sur demande");
    await page.key("Enter");
    assert.equal(await tag(), "De tête");
    assert.equal(await strokes(), 0);
    assert.equal(await page.ev(`[...document.querySelectorAll(".write-cell")].every(c => !c.innerHTML)`), true, "de tête : rien d'affiché");
    assert.equal(await page.ev(text("wkrWriteAdd")), "");
    await draw(.3, .5, 1.6, .5);
    await draw(2.3, .2, 2.3, .8);
    assert.equal(await strokes(), 2);
    await click("wkrWriteUndo");
    assert.equal(await strokes(), 1);
    await page.key("Enter");
    assert.equal(await page.ev(`document.querySelectorAll(".write-cell .answer").length`), 3);
    await page.screenshot(path.join(SHOTS, "mots-verifier.png"));
    await click("wkrWriteNo");
    assert.match(await page.ev(text("wkrWriteMsg")), /Raté/);
    await sleep(450);
    await click("wkrWriteGo");
    assert.equal(await tag(), "De tête", "kanji déjà montrés : pas une 2e fois");
    await sleep(450);

    // Mots longs, kana, répétition et téléphone.
    await page.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 2, mobile: true });
    await page.ev(`writing.queue.unshift({ chars: "食べ物屋さん", meaning: "Food Shop", reading: "たべものやさん" }); nextWritingWord(); setWritingPhase("check")`);
    assert.equal(await page.ev("writing.cols"), 3);
    assert.ok(await page.ev("document.documentElement.scrollWidth") <= 375, "rien ne dépasse en largeur");
    await page.screenshot(path.join(SHOTS, "mots-telephone.png"));
    await page.send("Emulation.clearDeviceMetricsOverride");
    await page.ev("judgeWriting(true)");
    await page.waitFor(`!document.getElementById("wkrPlay").classList.contains("hide") || writing`, "suite");
    if (await page.ev("!!writing")) await click("wkrWriteSkip");
    await page.waitFor(`!document.getElementById("wkrPlay").classList.contains("hide")`, "le quiz suit");
    assert.equal(fake.starts.length, 0, "écrire n'envoie rien à WaniKani");
    await click("wkrQuit");
    assert.deepEqual(page.errors, []);
  });

  await t.test("lire : extrait selon les mots WaniKani, furigana des inconnus, niveau, lu, livre entier, hors ligne", async () => {
    await fresh();
    const click = id => page.ev(`document.getElementById("${id}").click()`);
    const shown = id => page.waitFor(`document.getElementById("${id}")`, id);
    const body = () => page.ev(text("readBody"));
    const listed = () => page.waitFor("document.querySelector('#readList .sim-row')", "liste", 15000);
    await page.ev("clearReading(); localStorage.removeItem('kanji-reading-prefs-v1')");

    // Sans mot connu : on le dit, et on peut quand même ouvrir un livre.
    await page.ev("wk = null");
    await click("openRead");
    await shown("readFind");
    assert.match(await body(), /Aucun mot connu/);
    assert.equal(await page.ev("document.getElementById('readFind').disabled"), true);
    await listed();
    await page.ev("document.querySelector('#readList .sim-row').click()");
    await page.waitFor("readView", "livre");

    // Tous les mots de ごん狐 sauf un sur dix sont en cours (Apprentice).
    await page.ev(`(async () => {
      const { words } = await (await fetch("data/texts/a628.json")).json();
      wk = { key: settings.wk, subjects: {}, stages: {} };
      words.forEach(([c, rd], i) => { if (i % 10 === 9) return; wk.subjects[i] = { t: "v", c, rd }; wk.stages[i] = 1; });
    })()`);
    await click("readBack");
    await listed();
    await page.screenshot(path.join(SHOTS, "lire-accueil.png"));
    await click("readFind");
    await shown("readOther");
    assert.ok(parseInt(await page.ev(text("readTitle")), 10) >= 85, await page.ev(text("readTitle")));
    assert.equal(await page.ev(`[...document.querySelectorAll(".rw")].filter(e => e.dataset.id && !!e.querySelector("rt") === !!readStage[e.dataset.id]).length`), 0, "furigana : seulement les mots pas connus");
    assert.doesNotMatch(await page.ev("document.querySelector('.read-text').textContent"), /[{}|]/);
    assert.match(await page.ev(text("readLevel")), /N5 \d+ %[\s\S]*Apprenti \d+ %/);

    // Lu : synchronisé, plus proposé ; un second appui annule.
    await click("readDoneBtn");
    assert.match(await page.ev(text("readDoneBtn")), /annuler/);
    const unit = await page.ev("readKeys(readView)[0]");
    await page.waitFor(`syncOk && readDone[${JSON.stringify(unit)}][0] === 1`, "synchro");
    const again = await page.ev(`(async () => { await push(); const out = []; for (let i = 0; i < 25; i++) { const { found } = await askTexts("pick", { min: 0, len: 1, src: "", seen: [] }); out.push(found.work.id + ":" + found.from); } return out; })()`);
    assert.ok(!again.includes(unit), "déjà lu, mais reproposé");
    await click("readDoneBtn");
    assert.equal(await page.ev(`readDone[${JSON.stringify(unit)}][0]`), 0);

    // Filtre par niveau, recherche.
    await click("readBack");
    await listed();
    await page.ev(`document.querySelector('[data-level="1"]').click()`);
    await page.waitFor(`[...document.querySelectorAll("#readList .jlpt-tag")].length && [...document.querySelectorAll("#readList .jlpt-tag")].every(e => e.textContent === "N1")`, "niveau N1");
    await page.ev(`document.querySelector('[data-level=""]').click()`);
    await page.ev("document.getElementById('readSearch').value = 'ごん狐'; renderReadList()");
    await page.waitFor("document.querySelectorAll('#readList .sim-row').length === 1", "recherche");

    // ごん狐 en entier : mot marqué, page suivante, reprise, fini.
    await page.ev("document.querySelector('#readList .sim-row').click()");
    await shown("readNext");
    await page.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 2, mobile: true });
    const word = await page.ev(`(() => { const e = document.querySelector(".rw.new"); e.click(); return readView.data.words[e.dataset.id][0]; })()`);
    await sleep(100);
    await page.screenshot(path.join(SHOTS, "lire-livre.png"));
    assert.ok(await page.ev("document.documentElement.scrollWidth") <= 375, "rien ne dépasse en largeur");
    await click("readMark");
    assert.match(await page.ev(text("readLevel")), /≈ N3 Tout le livre[\s\S]*Marqué par toi/);
    assert.equal(await page.ev(`[...document.querySelectorAll(".rw.new")].filter(e => readView.data.words[e.dataset.id][0] === ${JSON.stringify(word)}).length`), 0);
    await click("readNext");
    assert.match(await body(), /Page 2 \//);
    await click("readBack");
    await page.waitFor("!document.getElementById('readStarted').classList.contains('hide')", "Continuer");
    await page.ev("document.querySelector('#readStarted .sim-row').click()");
    await shown("readPrev");
    assert.match(await body(), /Page 2 \//);
    await page.ev("openText(readView.work, { from: readView.work.n - 2, to: readView.work.n, book: true })");
    await click("readDoneBtn");
    assert.deepEqual(await page.ev("[readDone.a628[0], bookmarks.a628[0]]"), [1, 0]);
    await click("readBack");
    await page.ev(`document.querySelector('[data-done="yes"]').click()`);
    await page.ev("push().then(() => renderReadList())");
    await page.waitFor("document.querySelectorAll('#readList .sim-row').length === 1 && document.querySelector('#readList .read-ok')", "filtre « Lus »");

    // Hors ligne : des textes sont pris d'avance ; sans serveur, on cherche et on lit parmi eux.
    await click("readPack");
    await page.waitFor("/textes? sur cet appareil/.test(document.getElementById('readPackNote').textContent) && Object.keys(offlineTexts).length >= 8", "lot hors ligne", 15000);
    await page.screenshot(path.join(SHOTS, "lire-hors-ligne.png"));
    await page.ev("window.realFetch = fetch; window.fetch = () => Promise.reject(new TypeError('hors ligne')); readSeen.clear(); readPrefs.min = 80; readPrefs.done = ''");
    await click("readFind");
    await shown("readOther");
    assert.match(await body(), /Hors ligne : extrait choisi/);
    await click("readBack");
    await page.waitFor("/seulement les textes de cet appareil/.test(document.getElementById('readList').textContent)", "liste hors ligne");
    await page.ev("window.fetch = window.realFetch");
    await click("readBack");
    await page.send("Emulation.clearDeviceMetricsOverride");
    await page.ev("clearReading(); localStorage.removeItem('kanji-reading-prefs-v1'); localStorage.removeItem('kanji-offline-texts-v1')");
  });

  await t.test("kana : tableau entier, un raté revient dans la séance, au hasard, rien d'enregistré", async () => {
    const off = await startServer({ fakeUrl: fake.url });
    const click = id => page.ev(`document.getElementById("${id}").click()`);
    const visible = id => page.ev(`!document.getElementById("${id}").classList.contains("hide")`);
    const current = () => page.ev("session.current");
    // Les boutons d'action ignorent un 2e clic trop rapide (double-clic) : on répond directement.
    const answer = ok => page.ev(`reveal(); ${ok ? "judgeCorrect()" : "judge(false); next()"}`);
    try {
      await page.goto(off.url);
      await page.waitFor(`!document.getElementById("home").classList.contains("hide")`, "accueil");
      await page.screenshot(path.join(SHOTS, "kana-accueil.png"));
      const before = await page.ev("JSON.stringify([progress, introDays, activeDays])");

      // Chaque kana proposé a ses tracés ; 46 + 25 + 33 par écriture.
      assert.equal(await page.ev("Object.keys(KANA).length"), 208);
      assert.deepEqual(await page.ev("Object.keys(KANA).filter(k => !STROKES[k] || !KANA[k].romaji)"), []);

      await click("openKana");
      assert.equal(await page.ev(text("kanaGo")), "Commencer · 46 kana");
      await page.ev(`document.querySelector('#kana [data-script="hira"]').click()`);
      assert.equal(await page.ev(`document.getElementById("kanaGo").disabled`), true, "aucune écriture choisie");
      await page.ev(`document.querySelector('#kana [data-script="hira"]').click()`);
      await page.screenshot(path.join(SHOTS, "kana-choix.png"));

      // Tableau entier, dans l'ordre. え raté : revient après 4 autres cartes.
      await click("kanaGo");
      assert.equal(await page.ev(text("mean")), "a");
      const order = [];
      for (let i = 0; i < 9; i++) {
        const k = await current();
        order.push(k);
        await answer(!(k === "え" && order.indexOf("え") === i));
      }
      assert.equal(order.join(""), "あいうえおかきくえ");
      assert.equal(await page.ev(`document.querySelectorAll("#readings .ok").length`), 7);
      assert.equal(await page.ev(`document.querySelectorAll("#readings .late").length`), 1);
      assert.equal(await page.ev(text("count")), "8 / 46 kana");
      await click("back");
      assert.equal(await current(), "え", "« Précédent » annule la dernière réponse");
      await answer(true);

      await page.drag("#cv", 60, 40);
      await page.screenshot(path.join(SHOTS, "kana-ecrire.png"));
      await page.ev("document.activeElement.blur()");
      await page.key("Enter");
      assert.ok(await visible("grade"), "Entrée = Vérifier");
      assert.equal(await visible("known"), false);
      assert.equal(await visible("explain"), false);
      await sleep(1500);
      await page.screenshot(path.join(SHOTS, "kana-verifier.png"));
      await page.ev("toggleTablet()");
      await sleep(300);
      await page.screenshot(path.join(SHOTS, "kana-tablette.png"));
      await page.ev("toggleTablet()");
      await page.ev("judgeCorrect()");
      await page.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 2, mobile: true });
      await page.ev("reveal()");
      await sleep(300);
      assert.ok(await page.ev("document.documentElement.scrollWidth") <= 375, "rien ne dépasse en largeur");
      await page.screenshot(path.join(SHOTS, "kana-telephone.png"));
      await page.ev("judgeCorrect()");
      while (!(await visible("end"))) await answer(true);
      assert.equal(await page.ev(text("eOk")), "45");
      assert.equal(await page.ev(text("eKo")), "1");
      await page.screenshot(path.join(SHOTS, "kana-fin.png"));
      await page.send("Emulation.clearDeviceMetricsOverride");
      await click("kanaRedo");
      assert.equal(await current(), "え");
      assert.equal(await page.ev(text("count")), "0 / 1 kana");
      await answer(false);
      assert.equal(await current(), "え", "seul dans la file : il revient tout de suite");
      await answer(true);
      await click("again");

      // Au hasard : 20 kana différents, avec les sons combinés, dans les deux écritures ; pas de tableau.
      await click("openKana");
      await page.ev(`document.querySelector('#kana [data-script="kata"]').click(); document.querySelector('#kana [data-mode="random"]').click();
        document.getElementById("kanaCombined").click()`);
      assert.equal(await page.ev(text("kanaGo")), "Commencer · 20 kana");
      await click("kanaGo");
      assert.equal(await page.ev("new Set([session.current, ...session.queue]).size"), 20);
      assert.equal(await visible("readings"), false);
      await page.ev(`session.queue.unshift("きゃ"); next(); reveal()`);
      await sleep(3000);
      await page.screenshot(path.join(SHOTS, "kana-combine.png"));
      await click("quit");
      await click("again");

      assert.equal(await page.ev("JSON.stringify([progress, introDays, activeDays])"), before, "rien d'enregistré");

      // Une séance de kanji ensuite : ses propres éléments sont revenus.
      await click("learnBtn");
      assert.ok(await visible("known"));
      assert.ok(await visible("explain"));
      assert.equal(await page.ev(text("finalCap")), "Kanji");
      await click("quit");
      assert.equal(await visible("kanaEnd"), false);
      assert.equal(await visible("kanaRedo"), false);
      assert.deepEqual(page.errors, []);
    } finally { await page.send("Emulation.clearDeviceMetricsOverride"); await off.stop(); }
  });
});
