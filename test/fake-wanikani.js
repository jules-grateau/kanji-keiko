// Faux WaniKani pour les tests : un serveur HTTP local qui imite ce que l'appli utilise de l'API v2.
// Aucun test ne parle au vrai WaniKani (une review réelle ne s'annule pas).
//
// Comme le vrai (autant qu'on le sache) :
// - token exigé (401 sinon), en-tête Wanikani-Revision attendu ;
// - un POST avec un en-tête Origin est refusé en 422 « Unprocessable Content » (protection CSRF de Rails :
//   c'est ce qui arrivait au prototype ouvert en fichier local) ;
// - POST /reviews : 201 si l'assignment est disponible, sinon 422 avec un motif ; ensuite il n'est plus disponible ;
// - PUT /assignments/:id/start : 200 si l'item attend sa leçon (il passe en Apprentice 1), sinon 422 ;
// - pagination avec pages.next_url en https://api.wanikani.com/v2/… ;
// - en-têtes RateLimit-Remaining / RateLimit-Reset.
//
// Pour provoquer des pannes : fake.script.push({ method, path, status, body, headers }) répond une fois à la place
// de l'API ; { drop: true } coupe la connexion sans traiter ; { dropAfter: true } traite puis coupe (la requête a
// abouti mais la réponse est perdue) ; { delay } attend avant de répondre ; { run(fake) } change l'état avant.
const http = require("http");

const BASE = "https://api.wanikani.com/v2/";
const TOKEN = "test-token";
const TOKEN_READ_ONLY = "test-token-lecture";   // clé sans la permission reviews:create (ni assignments:start)
const TOKEN_NO_START = "test-token-reviews";     // clé avec reviews:create, sans assignments:start

const kanji = (id, c, m, readings, extra = {}) => ({
  id, object: "kanji", data: {
    characters: c, level: extra.level || 3,
    meanings: m.map((meaning, i) => ({ meaning, primary: i === 0, accepted_answer: true })),
    auxiliary_meanings: extra.aux || [],
    readings: readings.map(([reading, type, ok], i) => ({ reading, type, primary: i === 0, accepted_answer: ok })),
    component_subject_ids: extra.parts || [], amalgamation_subject_ids: extra.am || [], visually_similar_subject_ids: extra.sim || [],
    meaning_mnemonic: "Mnémo <kanji>sens</kanji> de " + c, reading_mnemonic: "Mnémo <reading>lecture</reading> de " + c,
  },
});
// Prononciation : deux voix (femme, homme), chacune en mp3 et en ogg, comme sur WaniKani.
const AUDIO = "https://files.wanikani.com/test/";
const audios = (id, reading) => [[1, "female"], [2, "male"]].flatMap(([actor, gender]) => [["audio/mpeg", "mp3"], ["audio/ogg", "ogg"]].map(([type, ext]) => ({
  url: AUDIO + id + "-" + gender + "." + ext, content_type: type,
  metadata: { gender, voice_actor_id: actor, pronunciation: reading, source_id: id * 10 + actor, voice_actor_name: "Test", voice_description: "Test" },
})));
const vocab = (id, c, m, reading, parts, level = 3) => ({
  id, object: "vocabulary", data: {
    characters: c, level, meanings: m.map((meaning, i) => ({ meaning, primary: i === 0, accepted_answer: true })),
    auxiliary_meanings: [], readings: [{ reading, primary: true, accepted_answer: true }], pronunciation_audios: audios(id, reading),
    component_subject_ids: parts, meaning_mnemonic: "Mnémo du mot " + c, reading_mnemonic: "Lecture du mot " + c,
  },
});
const radical = (id, c, m, level = 3) => ({
  id, object: "radical", data: {
    characters: c, level, meanings: [{ meaning: m, primary: true, accepted_answer: true }], auxiliary_meanings: [],
    character_images: [], amalgamation_subject_ids: [], meaning_mnemonic: "Mnémo du radical " + c,
  },
});

// Les items des tests, et la bonne réponse de chacun (sens, lecture en romaji).
const SUBJECTS = [
  kanji(101, "大", ["Big"], [["たい", "onyomi", true], ["おお", "kunyomi", false]], { am: [201] }),
  kanji(102, "山", ["Mountain"], [["さん", "onyomi", true], ["やま", "kunyomi", false]]),
  kanji(103, "川", ["River"], [["かわ", "kunyomi", true], ["せん", "onyomi", false]]),
  kanji(104, "口", ["Mouth"], [["こう", "onyomi", true]], { am: [202] }),
  kanji(105, "日", ["Sun", "Day"], [["にち", "onyomi", true]], { sim: [104] }),
  kanji(106, "月", ["Moon", "Month"], [["げつ", "onyomi", true]]),
  vocab(201, "大きい", ["Big", "Large"], "おおきい", [101]),
  vocab(202, "人口", ["Population"], "じんこう", [104]),
  radical(301, "一", "Ground"),
];
// Items en leçon (pas encore commencés), dans l'ordre des leçons de WaniKani.
const LESSONS = [
  radical(302, "丶", "Drop", 4),
  kanji(107, "木", ["Tree", "Wood"], [["もく", "onyomi", true], ["き", "kunyomi", false]], { level: 4, parts: [302], am: [203] }),
  kanji(108, "水", ["Water"], [["すい", "onyomi", true], ["みず", "kunyomi", false]], { level: 4 }),
  vocab(203, "木曜日", ["Thursday"], "もくようび", [107, 105], 4),
];
LESSONS.forEach((s, i) => { s.data.lesson_position = i; });
const LESSON_ANSWERS = {
  "丶": { m: "drop" }, "木": { m: "tree", r: "moku" }, "水": { m: "water", r: "sui" }, "木曜日": { m: "thursday", r: "mokuyoubi" },
};
const ANSWERS = {
  "大": { m: "big", r: "tai" }, "山": { m: "mountain", r: "san" }, "川": { m: "river", r: "kawa" },
  "口": { m: "mouth", r: "kou" }, "日": { m: "sun", r: "nichi" }, "月": { m: "moon", r: "getsu" },
  "大きい": { m: "large", r: "ookii" }, "人口": { m: "population", r: "jinkou" }, "一": { m: "ground" },
};

function createFakeWanikani(options = {}) {
  const fake = {
    requests: [],      // { method, path, headers, body }
    script: [],        // réponses imposées, une fois chacune (voir en tête)
    perPage: options.perPage || 500,
    vacation: false,
    url: "",
  };

  // État des assignments : un par subject, tous disponibles au départ.
  fake.reset = () => {
    fake.assignments = new Map(SUBJECTS.map(s => [s.id + 1000, {
      id: s.id + 1000, object: "assignment",
      data: { subject_id: s.id, subject_type: s.object, srs_stage: 3, available_at: new Date(Date.now() - 3600e3).toISOString(),
        started_at: "2026-01-01T00:00:00.000Z", unlocked_at: "2026-01-01T00:00:00.000Z", hidden: false },
    }]));
    for (const s of LESSONS) fake.assignments.set(s.id + 1000, { id: s.id + 1000, object: "assignment",
      data: { subject_id: s.id, subject_type: s.object, srs_stage: 0, available_at: null, started_at: null, unlocked_at: "2026-01-01T00:00:00.000Z", hidden: false } });
    fake.starts = [];    // leçons commencées : identifiants des assignments
    fake.reviews = [];   // reviews enregistrées : { assignment_id, incorrect_meaning_answers, incorrect_reading_answers }
    fake.requests = [];
    fake.script = [];
  };
  fake.reset();
  // Vérification de la permission (review pour l'assignment 0, qui n'existe pas) : à part des vrais envois.
  const isProbe = r => (r.method === "POST" && /"assignment_id":0\b/.test(r.body)) || (r.method === "PUT" && r.path === "assignments/0/start");
  fake.posts = () => fake.requests.filter(r => r.method === "POST" && !isProbe(r));
  fake.probes = () => fake.requests.filter(isProbe);

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "RateLimit-Limit": "60", "RateLimit-Remaining": "50",
      "RateLimit-Reset": String(Math.ceil(Date.now() / 1000) + 30), ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const collection = (path, items, params) => {
    const after = +params.get("page_after_id") || 0;
    const rest = items.filter(i => i.id > after).sort((a, b) => a.id - b.id);
    const page = rest.slice(0, fake.perPage);
    let next = null;
    if (rest.length > page.length) {
      const p = new URLSearchParams(params);
      p.set("page_after_id", page[page.length - 1].id);
      next = BASE + path + "?" + p;
    }
    return { object: "collection", url: BASE + path, pages: { per_page: fake.perPage, next_url: next, previous_url: null },
      total_count: items.length, data_updated_at: new Date().toISOString(), data: page };
  };
  const lesson = a => a.data.srs_stage === 0 && !a.data.started_at && a.data.unlocked_at && !a.data.hidden;
  const available = a => a.data.available_at && new Date(a.data.available_at) <= new Date() && !a.data.hidden;

  function route(req, res, path, params, body) {
    if (req.headers.authorization === "Bearer " + TOKEN_READ_ONLY && req.method !== "GET") return json(res, 403, { error: "Forbidden", code: 403 });
    if (req.headers.authorization === "Bearer " + TOKEN_NO_START && req.method === "PUT") return json(res, 403, { error: "Forbidden", code: 403 });
    if (![TOKEN, TOKEN_READ_ONLY, TOKEN_NO_START].map(t => "Bearer " + t).includes(req.headers.authorization))
      return json(res, 401, { error: "Unauthorized. Nice try.", code: 401 });
    if (req.method !== "GET" && req.headers.origin !== undefined) return json(res, 422, { status: 422, error: "Unprocessable Content" });

    if (req.method === "GET" && path === "user") {
      return json(res, 200, { object: "user", data: { username: "testeur", level: 3, subscription: { max_level_granted: 60 },
        current_vacation_started_at: fake.vacation ? new Date().toISOString() : null } });
    }
    if (req.method === "GET" && path === "subjects") {
      const ids = (params.get("ids") || "").split(",").filter(Boolean).map(Number);
      return json(res, 200, collection("subjects", SUBJECTS.concat(LESSONS).filter(s => !ids.length || ids.includes(s.id)), params));
    }
    if (req.method === "GET" && path === "study_materials") return json(res, 200, collection("study_materials", [], params));
    if (req.method === "GET" && path === "assignments") {
      let list = [...fake.assignments.values()];
      if (params.get("immediately_available_for_review") === "true") list = list.filter(available);
      if (params.get("immediately_available_for_lessons") === "true") list = list.filter(lesson);
      if (params.get("hidden") === "false") list = list.filter(a => !a.data.hidden);
      return json(res, 200, collection("assignments", list, params));
    }
    const one = path.match(/^assignments\/(\d+)$/);
    if (req.method === "GET" && one) {
      const a = fake.assignments.get(+one[1]);
      return a ? json(res, 200, a) : json(res, 404, { error: "Not found", code: 404 });
    }
    const st = path.match(/^assignments\/(\d+)\/start$/);
    if (req.method === "PUT" && st) {
      const a = fake.assignments.get(+st[1]);
      if (!a) return json(res, 404, { error: "Not found", code: 404 });
      if (!lesson(a)) return json(res, 422, { error: "Assignment has already been started", code: 422 });
      const at = new Date();
      Object.assign(a.data, { srs_stage: 1, started_at: at.toISOString(), available_at: new Date(+at + 4 * 3600e3).toISOString() });
      fake.starts.push(a.id);
      return json(res, 200, a);
    }
    if (req.method === "POST" && path === "reviews") {
      let r;
      try { r = JSON.parse(body).review; } catch (e) { return json(res, 422, { error: "Unprocessable Entity" }); }
      const a = fake.assignments.get(r.assignment_id);
      if (!a) return json(res, 404, { error: "Not found", code: 404 });
      if (!available(a)) return json(res, 422, { error: "Assignment is not available for review", code: 422 });
      fake.reviews.push(r);
      const before = a.data.srs_stage;
      a.data.srs_stage = r.incorrect_meaning_answers + r.incorrect_reading_answers ? Math.max(1, before - 1) : before + 1;
      a.data.available_at = new Date(Date.now() + 86400e3).toISOString();
      return json(res, 201, { id: 900000 + fake.reviews.length, object: "review", data: { ...r, starting_srs_stage: before, ending_srs_stage: a.data.srs_stage },
        resources_updated: { assignment: a } });
    }
    json(res, 404, { error: "Not found", code: 404 });
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", async () => {
      const url = new URL(req.url, "http://x");
      const path = url.pathname.replace(/^\/v2\//, "");
      const body = Buffer.concat(chunks).toString("utf8");
      fake.requests.push({ method: req.method, path, query: url.search, headers: req.headers, body });
      const probe = isProbe({ method: req.method, path, body });   // les pannes programmées visent les vrais envois, sauf { probe: true }
      const i = fake.script.findIndex(s => (!s.method || s.method === req.method) && (!s.path || s.path === path) && !!s.probe === probe);
      const step = i >= 0 ? fake.script.splice(i, 1)[0] : null;
      if (step && step.delay) await new Promise(r => setTimeout(r, step.delay));
      if (step && step.run) step.run(fake, body);   // changer l'état avant de répondre (ex. item fait ailleurs)
      if (step && step.drop) return req.socket.destroy();
      if (step && step.status) return json(res, step.status, step.body || {}, typeof step.headers === "function" ? step.headers() : step.headers);
      if (step && step.dropAfter) {   // la requête aboutit, la réponse se perd
        const fakeRes = { writeHead() {}, end() { req.socket.destroy(); } };
        return route(req, fakeRes, path, url.searchParams, body);
      }
      route(req, res, path, url.searchParams, body);
    });
  });

  fake.start = () => new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    fake.url = `http://127.0.0.1:${server.address().port}/v2/`;
    resolve(fake);
  }));
  fake.stop = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  // fetch qui envoie à ce faux serveur ce qui était destiné à api.wanikani.com.
  fake.fetch = (url, opt) => globalThis.fetch(String(url).startsWith(BASE) ? fake.url + String(url).slice(BASE.length) : url, opt);
  return fake;
}

module.exports = { AUDIO, createFakeWanikani, TOKEN, TOKEN_READ_ONLY, TOKEN_NO_START, BASE, ANSWERS, SUBJECTS, LESSONS, LESSON_ANSWERS };
