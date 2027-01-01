// « Lire » : règles des mots connus (js/known-words.js) et recherche des textes par le serveur (src/texts.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer, sessionCookie, sleep } = require("./helpers");
const { wordChecker, choosePassage } = require("../public/js/known-words");

test("mots connus : autres écritures, autres lectures, mots marqués", () => {
  const check = wordChecker({
    vocab: [["見上げる", "みあげる", 1], ["機械", "きかい", 1], ["家", "いえ", 5], ["話", "はなし", 1], ["勉強する", "べんきょうする", 9], ["山", "やま", 3]],
    kanji: [["家", ["か", "いえ", "うち"], 5], ["村", ["そん", "むら"], 2]], marks: { "狐": 1, "山": 0 } });
  const stages = { "見上げる みあげる": 1, "見あげる みあげる": 1, "機会 きかい": 0, "家 うち": 5, "お話 おはなし": 1, "勉強 べんきょう": 9, "村 むら": 2, "村 ざい": 0, "猫 ねこ": 0, "狐 きつね": 10, "山 やま": 0 };
  for (const [w, stage] of Object.entries(stages)) assert.equal(check(...w.split(" ")), stage, w);
});

test("choix : au-dessus du seuil, sinon le plus proche", () => {
  const p = (from, share) => ({ from, share });
  for (let i = 0; i < 20; i++) assert.ok(choosePassage([[p(0, 0.9), p(1, 0.5)], [p(2, 0.85)], []], 85).share >= 0.85);
  assert.deepEqual(choosePassage([[p(0, 0.3)], [p(1, 0.5)]], 85), { from: 1, share: 0.5, below: true });
  assert.equal(choosePassage([[]], 85), null);
});

test("serveur : mots demandés une fois, extrait, liste, lot, texte ; connecté seulement", async () => {
  const srv = await startServer({}), cookie = { Cookie: "kk_session=" + sessionCookie() };
  const ask = (body, headers = cookie) => fetch(srv.url + "api/texts", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await ask({ action: "pick", key: "k" }, {})).status, 401);
    assert.equal((await fetch(srv.url + "data/texts/a628.json")).status, 401);
    let res;
    for (let i = 0; i < 50 && (res = await ask({ action: "list", key: "k" })).status === 503; i++) await sleep(50);   // index au démarrage
    assert.equal(res.status, 409);
    const text = await (await fetch(srv.url + "data/texts/a628.json", { headers: cookie })).json();
    assert.ok(text.units.length > 5 && text.words.every(w => w.length === 4));
    const known = { vocab: text.words.map(([w, r]) => [w, r, 1]), kanji: [], marks: {} };
    const list = await (await ask({ action: "list", key: "k", known })).json();
    assert.equal(list.works[0].id, "a628");
    assert.equal(list.works[0].share, 1);
    assert.equal(list.works[0].blocks, undefined);
    const { found } = await (await ask({ action: "pick", key: "k", min: 100, len: 2, src: "aozora" })).json();
    assert.deepEqual([found.work.id, found.to - found.from, found.share], ["a628", 2, 1]);
    // Tout ごん狐 lu : plus proposé, filtre « Lus ».
    await fetch(srv.url + "api/state", { method: "PUT", headers: { "Content-Type": "application/json", ...cookie }, body: JSON.stringify({ reads: { a628: [1, 5], "../x": [1, 5], "a1:2": [3, 5] }, marks: { a628: [4, 5], a1: [-1, 5] } }) });
    const state = await (await fetch(srv.url + "api/state", { headers: cookie })).json();
    assert.deepEqual([state.reads, state.marks], [{ a628: [1, 5] }, { a628: [4, 5] }]);
    assert.notEqual((await (await ask({ action: "pick", key: "k", min: 100, len: 2, src: "aozora" })).json()).found.work.id, "a628");
    assert.equal((await (await ask({ action: "list", key: "k", done: "yes" })).json()).total, 1);
    assert.ok(!(await (await ask({ action: "pack", key: "k", min: 80, count: 30, have: [] })).json()).works.some(w => w.id === "a628"));
    assert.equal((await ask({ action: "list", key: "autre" })).status, 409, "mots changés : redemandés");
    assert.equal((await ask({ action: "constructor", key: "k" })).status, 400);
    assert.equal((await ask(null)).status, 400);
    assert.equal((await ask({ action: "list", key: "z", known: { vocab: "x" } })).status, 409);
    assert.equal((await fetch(srv.url + "data/texts/a999999.json", { headers: cookie })).status, 404);
  } finally { await srv.stop(); }
});
