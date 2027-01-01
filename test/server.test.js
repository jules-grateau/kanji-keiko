// Le vrai server.js : démarrage sans token, routes protégées par la session, reste de l'appli intact.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer, sessionCookie, setKey } = require("./helpers");
const { createFakeWanikani, TOKEN } = require("./fake-wanikani");

let fake;
test.before(async () => { fake = await createFakeWanikani().start(); });
test.after(() => fake.stop());

const get = (srv, p, cookie) => fetch(srv.url + p, { headers: cookie ? { Cookie: "kk_session=" + cookie } : {} });

test("sans clé WaniKani dans les réglages : seule la fonctionnalité est désactivée", async () => {
  const srv = await startServer({ fakeUrl: fake.url });
  try {
    assert.equal((await get(srv, "")).status, 200);
    const st = await get(srv, "api/wk/status", sessionCookie());
    assert.deepEqual(await st.json(), { enabled: false, reason: "Pas de clé WaniKani sur ton compte : ajoute-la dans Réglages → WaniKani." });
    const u = await get(srv, "api/wk/v2/user", sessionCookie());
    assert.equal(u.status, 503);
    // La progression d'écriture marche toujours.
    const put = await fetch(srv.url + "api/state", { method: "PUT", headers: { Cookie: "kk_session=" + sessionCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ srs: { "日": [2, Date.now() + 864e5, 1, 0] } }) });
    assert.equal(put.status, 200);
    assert.ok((await put.json()).srs["日"]);
  } finally { await srv.stop(); }
});

test("mots connus : par mot, le plus récent gagne ; le reste est refusé ; réinitialisation", async () => {
  const srv = await startServer({ fakeUrl: fake.url });
  const put = async body => (await (await fetch(srv.url + "api/state", { method: "PUT", headers: { "Content-Type": "application/json", Cookie: "kk_session=" + sessionCookie() },
    body: JSON.stringify(body) })).json()).words;
  try {
    assert.deepEqual(await put({ words: { "狐": [1, 100], "村": [2, 1], "山": "x", "": [1, 1], ["あ".repeat(31)]: [1, 1], constructor: [1, 5] } }), { "狐": [1, 100], constructor: [1, 5] });
    assert.deepEqual(await put({ words: { "狐": [0, 50] } }), { "狐": [1, 100], constructor: [1, 5] }, "plus ancien : ignoré");
    assert.equal((await put({ words: { "狐": [0, 200] } }))["狐"][0], 0);
    assert.deepEqual(await put({ reset: true }), {});
  } finally { await srv.stop(); }
});

test("confusions : par paire, la plus récente gagne ; le reste est refusé ; réinitialisation", async () => {
  const srv = await startServer({ fakeUrl: fake.url });
  const put = async body => (await (await fetch(srv.url + "api/state", { method: "PUT", headers: { Cookie: "kk_session=" + sessionCookie(), "Content-Type": "application/json" },
    body: JSON.stringify(body) })).json()).conf;
  try {
    assert.deepEqual(await put({ conf: { "待持": [2, 100], "待": [1, 1], "待持侍": [1, 1], "土士": [-1, 1], "末未": "x" } }), { "待持": [2, 100] });
    assert.deepEqual(await put({ conf: { "待持": [5, 50] } }), { "待持": [2, 100] }, "plus ancien : ignoré");
    assert.deepEqual(await put({ conf: { "待持": [0, 200] } }), { "待持": [0, 200] }, "« je ne les confonds plus » gagne");
    assert.deepEqual(await put({ srs: {} }), { "待持": [0, 200] }, "ancienne version de l'appli : rien de perdu");
    assert.deepEqual(await put({ reset: true }), {});
  } finally { await srv.stop(); }
});

test("routes WaniKani réservées aux utilisateurs connectés", async () => {
  fake.reset();
  const srv = await startServer({ fakeUrl: fake.url });
  try {
    await setKey(srv.url, sessionCookie(), TOKEN);
    for (const p of ["api/wk/status", "api/wk/v2/user", "api/wk/v2/assignments"]) assert.equal((await get(srv, p)).status, 401, p);
    const post = await fetch(srv.url + "api/wk/v2/reviews", { method: "POST", body: JSON.stringify({ review: { assignment_id: 1101, incorrect_meaning_answers: 0, incorrect_reading_answers: 0 } }) });
    assert.equal(post.status, 401);
    assert.equal(fake.requests.length, 0);

    const ok = await get(srv, "api/wk/v2/user", sessionCookie());
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).data.username, "testeur");
    assert.equal(fake.requests[0].headers.origin, undefined);
    assert.equal(fake.requests[0].headers.cookie, undefined, "le cookie de session ne part pas chez WaniKani");
    assert.equal(fake.requests[0].headers.authorization, "Bearer " + TOKEN, "la clé des réglages du compte");
  } finally { await srv.stop(); }
});

test("la clé n'apparaît jamais dans les logs, même en cas d'erreur", async () => {
  fake.reset();
  const srv = await startServer({ fakeUrl: fake.url });
  try {
    await setKey(srv.url, sessionCookie(), TOKEN);
    fake.script.push({ path: "user", status: 401, body: { error: "Unauthorized" } });
    fake.script.push({ path: "user", drop: true });
    await get(srv, "api/wk/v2/user", sessionCookie());
    await get(srv, "api/wk/v2/user", sessionCookie());
    assert.match(srv.output(), /WaniKani GET user/);
    assert.ok(!srv.output().includes(TOKEN));
  } finally { await srv.stop(); }
});
