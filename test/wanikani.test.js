// Relais WaniKani (src/wanikani.js), contre le faux WaniKani : liste blanche, en-têtes, erreurs, limite, cache.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.GOOGLE_CLIENT_ID ||= "test.apps.googleusercontent.com";
process.env.DATA_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), "kk-test-"));
const { send, readJson } = require("../src/http");
const { createWanikani } = require("../src/wanikani");
const { createFakeWanikani, TOKEN, TOKEN_READ_ONLY, TOKEN_NO_START } = require("./fake-wanikani");

const quiet = { warn() {}, log() {}, error() {} };

// Petit serveur autour du relais, comme dans server.js ; l'utilisateur connecté vient de l'en-tête x-email,
// sa clé WaniKani (ses réglages) de `keys` : { email: clé }.
// Horloge simulée : attendre fait avancer le temps au lieu de bloquer le test. `slept` : les attentes demandées.
async function relay(options) {
  let t = Date.now();
  const slept = [];
  const keys = options.keys || { "moi@example.com": options.token };
  const wk = createWanikani({ log: quiet, now: () => t, sleep: async ms => { slept.push(ms); t += ms; }, keyOf: u => keys[u.email] || "", ...options });
  const server = http.createServer((req, res) => {
    wk.handle(req, res, { id: "u1", email: req.headers["x-email"] || "moi@example.com" }, { send, readJson })
      .catch(e => { if (!res.headersSent) send(res, 500, { error: e.message }); });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const call = async (p, opt = {}) => {
    const r = await fetch(base + p, opt);
    return { status: r.status, body: await r.json() };
  };
  return { call, slept, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) };
}

let fake;
test.before(async () => { fake = await createFakeWanikani().start(); });
test.after(() => fake.stop());
test.beforeEach(() => { fake.reset(); fake.perPage = 500; });

test("pas de clé dans les réglages : fonctionnalité désactivée, aucun appel à WaniKani", async () => {
  const r = await relay({ token: "", fetch: fake.fetch });
  const st = await r.call("api/wk/status");
  assert.equal(st.status, 200);
  assert.equal(st.body.enabled, false);
  assert.match(st.body.reason, /Réglages → WaniKani/);
  const u = await r.call("api/wk/v2/user");
  assert.equal(u.status, 503);
  assert.equal(u.body.disabled, true);
  assert.equal(fake.requests.length, 0);
  await r.close();
});

test("chaque compte avec sa clé : jamais celle d'un autre, cache et limite séparés", async () => {
  const r = await relay({ keys: { "moi@example.com": TOKEN, "autre@example.com": "cle-de-l-autre" }, fetch: fake.fetch });
  assert.equal((await r.call("api/wk/status", { headers: { "x-email": "sanscle@example.com" } })).body.enabled, false);
  assert.equal((await r.call("api/wk/v2/user", { headers: { "x-email": "sanscle@example.com" } })).status, 503);
  assert.equal(fake.requests.length, 0);
  await r.call("api/wk/v2/subjects?ids=101");
  const other = await r.call("api/wk/v2/subjects?ids=101", { headers: { "x-email": "autre@example.com" } });
  assert.deepEqual([other.status, other.body.wk], [502, 401], "l'autre compte n'a pas la réponse en cache de ma clé");
  assert.deepEqual(fake.requests.map(q => q.headers.authorization), ["Bearer " + TOKEN, "Bearer cle-de-l-autre"]);
  await r.close();
});

test("en-têtes envoyés à WaniKani : token et version, jamais Origin, Referer ni cookies", async () => {
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  const res = await r.call("api/wk/v2/user", { headers: { Origin: "null", Referer: "file:///grille.html", Cookie: "kk_session=secret" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.username, "testeur");
  const h = fake.requests[0].headers;
  assert.equal(h.authorization, "Bearer " + TOKEN);
  assert.equal(h["wanikani-revision"], "20170710");
  assert.equal(h.origin, undefined);
  assert.equal(h.referer, undefined);
  assert.equal(h.cookie, undefined);
  // La réponse au navigateur ne contient pas le token.
  assert.ok(!JSON.stringify(res.body).includes(TOKEN));
  await r.close();
});

test("liste blanche : chemins, méthodes et paramètres", async () => {
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  for (const p of ["api/wk/v2/summary", "api/wk/v2/reviews", "api/wk/v2/level_progressions", "api/wk/v2/assignments/12/start",
    "api/wk/v2/assignments/abc", "api/wk/v2/user/../summary", "api/wk/v2/https://evil.example/", "api/wk/v2/subjects?ids=1&evil=2",
    "api/wk/v2/subjects?ids=1%0D%0AX:y"]) {
    const res = await r.call(p);
    assert.ok([404, 405].includes(res.status), p + " → " + res.status);
  }
  assert.equal((await r.call("api/wk/v2/assignments/1101", { method: "PUT" })).status, 405);
  assert.equal((await r.call("api/wk/v2/subjects", { method: "POST", body: "{}" })).status, 405);
  assert.equal((await r.call("api/wk/autre")).status, 404);
  assert.equal(fake.requests.length, 0, "rien n'est parti chez WaniKani");
  await r.close();
});

test("pagination : next_url réécrit vers notre serveur, et il marche", async () => {
  fake.perPage = 4;
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  let url = "api/wk/v2/assignments?immediately_available_for_review=true", all = [];
  while (url) {
    const res = await r.call(url);
    assert.equal(res.status, 200);
    all = all.concat(res.body.data);
    url = res.body.pages.next_url;
    if (url) assert.match(url, /^api\/wk\/v2\/assignments\?/);
  }
  assert.equal(all.length, 9);
  await r.close();
});

test("subjects?ids= : gardés en mémoire, WaniKani n'est appelé que pour ceux qui manquent", async () => {
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  const a = await r.call("api/wk/v2/subjects?ids=101,102");
  assert.deepEqual(a.body.data.map(s => s.id), [101, 102]);
  const b = await r.call("api/wk/v2/subjects?ids=102,101,103");
  assert.deepEqual(b.body.data.map(s => s.id), [102, 101, 103]);
  const asked = fake.requests.filter(q => q.path === "subjects").map(q => new URLSearchParams(q.query).get("ids"));
  assert.deepEqual(asked, ["101,102", "103"]);
  assert.equal((await r.call("api/wk/v2/subjects?ids=1,-2")).status, 400);
  await r.close();
});

test("POST reviews : corps vérifié et reconstruit", async () => {
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  const post = body => r.call("api/wk/v2/reviews", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  for (const bad of [
    {}, { review: { assignment_id: 1101 } },
    { review: { assignment_id: 1101, incorrect_meaning_answers: -1, incorrect_reading_answers: 0 } },
    { review: { assignment_id: "1101", incorrect_meaning_answers: 0, incorrect_reading_answers: 0 } },
    { review: { assignment_id: 1101, incorrect_meaning_answers: 0, incorrect_reading_answers: 0, created_at: "2020-01-01" } },
    { review: { subject_id: 101, incorrect_meaning_answers: 0, incorrect_reading_answers: 0 } },
  ]) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  assert.equal(fake.requests.length, 0);

  const ok = await post({ review: { assignment_id: 1101, incorrect_meaning_answers: 2, incorrect_reading_answers: 1 } });
  assert.equal(ok.status, 201);
  assert.deepEqual(fake.reviews, [{ assignment_id: 1101, incorrect_meaning_answers: 2, incorrect_reading_answers: 1 }]);
  assert.equal(fake.posts()[0].headers["content-type"], "application/json");
  assert.equal(fake.posts()[0].headers.origin, undefined);

  // Deuxième fois : WaniKani refuse, le motif exact arrive au navigateur.
  const again = await post({ review: { assignment_id: 1101, incorrect_meaning_answers: 0, incorrect_reading_answers: 0 } });
  assert.equal(again.status, 502);
  assert.equal(again.body.wk, 422);
  assert.equal(again.body.error, "Assignment is not available for review");
  await r.close();
});

test("can-send : une clé sans reviews:create est repérée avant tout envoi, sans rien enregistrer", async () => {
  const r = await relay({ keys: { "moi@example.com": TOKEN, "lecture@example.com": TOKEN_READ_ONLY, "fausse@example.com": "fausse" }, fetch: fake.fetch });
  const ok = await r.call("api/wk/can-send");
  assert.deepEqual([ok.status, ok.body], [200, { ok: true }]);
  const ro = await r.call("api/wk/can-send", { headers: { "x-email": "lecture@example.com" } });
  assert.deepEqual([ro.status, ro.body.ok, ro.body.wk], [200, false, 403]);
  const bad = await r.call("api/wk/can-send", { headers: { "x-email": "fausse@example.com" } });
  assert.deepEqual([bad.body.ok, bad.body.wk], [false, 401]);
  assert.equal(fake.reviews.length, 0, "rien n'est enregistré");
  assert.ok(fake.probes().every(p => JSON.parse(p.body).review.assignment_id === 0));
  const n = fake.requests.length;
  await r.call("api/wk/can-send");
  assert.equal(fake.requests.length, n, "réponse gardée un moment");
  assert.equal((await r.call("api/wk/can-send", { headers: { "x-email": "sanscle@example.com" } })).status, 503);
  await r.close();
});

test("PUT assignments/:id/start : seul l'identifiant part, corps vide exigé", async () => {
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  const put = (p, body = "{}", method = "PUT") => r.call(p, { method, headers: { "Content-Type": "application/json" }, body });
  for (const [p, body, method] of [
    ["api/wk/v2/assignments/1107/start", '{"started_at":"2020-01-01T00:00:00Z"}'],
    ["api/wk/v2/assignments/1107/start", "[]"],
    ["api/wk/v2/assignments/1107/start", "pas du json"],
    ["api/wk/v2/assignments/1107/start?x=1", "{}"],
    ["api/wk/v2/assignments/0/start", "{}"],
  ]) assert.equal((await put(p, body, method)).status, 400, p + " " + body);
  assert.equal((await put("api/wk/v2/assignments/1107/start", "{}", "POST")).status, 405);
  assert.equal((await put("api/wk/v2/assignments/1107/stop")).status, 405);
  assert.equal(fake.requests.length, 0, "rien n'est parti chez WaniKani");

  const ok = await put("api/wk/v2/assignments/1107/start");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.srs_stage, 1);
  assert.deepEqual(fake.starts, [1107]);
  const q = fake.requests[0];
  assert.deepEqual([q.method, q.path, q.body, q.headers.origin, q.headers.cookie], ["PUT", "assignments/1107/start", "{}", undefined, undefined]);
  const again = await put("api/wk/v2/assignments/1107/start");
  assert.deepEqual([again.status, again.body.wk, again.body.error], [502, 422, "Assignment has already been started"]);
  await r.close();
});

test("can-start : une clé sans assignments:start est repérée avant toute leçon", async () => {
  const r = await relay({ keys: { "moi@example.com": TOKEN, "reviews@example.com": TOKEN_NO_START }, fetch: fake.fetch });
  assert.deepEqual((await r.call("api/wk/can-start")).body, { ok: true });
  const no = await r.call("api/wk/can-start", { headers: { "x-email": "reviews@example.com" } });
  assert.deepEqual([no.body.ok, no.body.wk], [false, 403]);
  assert.deepEqual((await r.call("api/wk/can-send", { headers: { "x-email": "reviews@example.com" } })).body, { ok: true }, "chaque permission à part");
  assert.equal(fake.starts.length, 0);
  assert.ok(fake.requests.filter(q => q.method === "PUT").every(q => q.path === "assignments/0/start"));
  await r.close();
});

test("erreurs WaniKani relayées : 401, 403, 404", async () => {
  const bad = await relay({ token: "mauvais", fetch: fake.fetch });
  const u = await bad.call("api/wk/v2/user");
  assert.deepEqual([u.status, u.body.wk], [502, 401]);
  await bad.close();

  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  fake.script.push({ method: "POST", path: "reviews", status: 403, body: { error: "Forbidden: missing reviews:create", code: 403 } });
  const f = await r.call("api/wk/v2/reviews", { method: "POST", body: JSON.stringify({ review: { assignment_id: 1101, incorrect_meaning_answers: 0, incorrect_reading_answers: 0 } }) });
  assert.deepEqual([f.status, f.body.wk, f.body.error], [502, 403, "Forbidden: missing reviews:create"]);
  const n = await r.call("api/wk/v2/assignments/999");
  assert.deepEqual([n.status, n.body.wk], [502, 404]);
  await r.close();
});

test("429 : réessayé après la fin de la fenêtre, puis transmis si ça dure", async () => {
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  const slept = r.slept;
  const reset = String(Math.ceil(Date.now() / 1000) + 1);
  fake.script.push({ path: "user", status: 429, body: { error: "Too Many Requests", code: 429 }, headers: { "RateLimit-Remaining": "0", "RateLimit-Reset": reset } });
  const once = await r.call("api/wk/v2/user");
  assert.equal(once.status, 200);
  assert.equal(fake.requests.length, 2);
  assert.ok(slept.length >= 1, "a attendu la fin de la fenêtre");

  for (let i = 0; i < 3; i++) fake.script.push({ path: "user", status: 429, body: { error: "Too Many Requests", code: 429 } });
  const still = await r.call("api/wk/v2/user");
  assert.deepEqual([still.status, still.body.wk], [502, 429]);
  await r.close();
});

test("limite de 60 par minute (55 gardées pour le relais) : il attend avant de la dépasser", async () => {
  let t = 1e12;
  const slept = [];
  const r = await relay({ token: TOKEN, fetch: fake.fetch, now: () => t, sleep: async ms => { slept.push(ms); t += ms; } });
  for (let i = 0; i < 55; i++) await r.call("api/wk/v2/user");
  assert.equal(slept.length, 0);
  await r.call("api/wk/v2/user");
  assert.equal(slept.length, 1);
  assert.ok(slept[0] >= 59000 && slept[0] <= 61000, "attend la fin de la minute : " + slept[0]);
  await r.close();
});

test("coupure réseau : 504, et pour un POST le navigateur sait que l'issue est inconnue", async () => {
  const r = await relay({ token: TOKEN, fetch: fake.fetch });
  fake.script.push({ path: "user", drop: true });
  const g = await r.call("api/wk/v2/user");
  assert.deepEqual([g.status, g.body.network], [504, true]);
  fake.script.push({ method: "POST", path: "reviews", dropAfter: true });
  const p = await r.call("api/wk/v2/reviews", { method: "POST", body: JSON.stringify({ review: { assignment_id: 1102, incorrect_meaning_answers: 0, incorrect_reading_answers: 0 } }) });
  assert.equal(p.status, 504);
  assert.equal(fake.reviews.length, 1, "la review est pourtant enregistrée côté WaniKani");
  await r.close();
});
