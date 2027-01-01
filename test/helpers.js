// Outils des tests : lancer le vrai server.js (WaniKani remplacé par le faux), fabriquer un cookie de session,
// et piloter Chrome sans fenêtre par le protocole DevTools (aucune dépendance : WebSocket est fourni par Node 22).
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const FIXTURES = path.join(__dirname, "fixtures/texts");
const SECRET = "secret-des-tests";
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Lance server.js sur un port libre. Renvoie { url, stop, output }.
async function startServer({ fakeUrl } = {}) {
  // Textes de « Lire » : quelques vrais textes (test/fixtures/texts, fait par scripts/build-texts.js avec ONLY).
  const textsServer = http.createServer((req, res) => fs.readFile(path.join(FIXTURES, path.normalize(req.url)), (e, body) => { res.writeHead(e ? 404 : 200); res.end(body); }));
  await new Promise(r => textsServer.listen(0, "127.0.0.1", r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kk-srv-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, GOOGLE_CLIENT_ID: "test.apps.googleusercontent.com", SESSION_SECRET: SECRET, DATA_DIR: dataDir,
    PORT: String(port), HOST: "127.0.0.1", COOKIE_SECURE: "0", FAKE_WK_URL: fakeUrl || "http://127.0.0.1:9/v2/",
    TEXTS_URL: `http://127.0.0.1:${textsServer.address().port}/` };
  const proc = spawn(process.execPath, ["-r", path.join(__dirname, "redirect-fetch.js"), "server.js"], { cwd: ROOT, env });
  let output = "";
  proc.stdout.on("data", d => { output += d; });
  proc.stderr.on("data", d => { output += d; });
  for (let i = 0; i < 100 && !output.includes("kanji-keiko sur"); i++) {
    if (proc.exitCode !== null) throw new Error("le serveur s'est arrêté :\n" + output);
    await sleep(50);
  }
  if (!output.includes("kanji-keiko sur")) throw new Error("le serveur ne démarre pas :\n" + output);
  return {
    url: `http://127.0.0.1:${port}/`,
    output: () => output,
    stop: () => new Promise(r => { textsServer.close(); textsServer.closeAllConnections(); proc.once("exit", r); proc.kill(); }),
  };
}

// Cookie de session valide (même format que src/session.js), pour entrer sans passer par Google.
function sessionCookie(user = { id: "g-1", email: "moi@example.com", name: "Moi" }) {
  const payload = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + 3600e3 })).toString("base64url");
  return payload + "." + crypto.createHmac("sha256", SECRET).update(payload).digest("base64url");
}

// Met une clé WaniKani dans les réglages du compte, comme Réglages → WaniKani.
async function setKey(url, cookie, key) {
  const res = await fetch(url + "api/state", { method: "PUT", headers: { Cookie: "kk_session=" + cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ settings: { skip: [], goal: 10, hard: false, wk: key, t: Date.now() } }) });
  if (!res.ok) throw new Error("clé non enregistrée : " + res.status);
}

function findChrome() {
  const list = [process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  return list.find(p => p && fs.existsSync(p)) || null;
}

// Chrome sans fenêtre, un onglet. Renvoie une page avec : send (commande DevTools), ev (évaluer du JS),
// type, key, tap, waitFor, errors (exceptions JS de la page), close.
async function launchChrome() {
  const exe = findChrome();
  if (!exe) return null;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "kk-chrome-"));
  const proc = spawn(exe, ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + profile, "--no-first-run",
    "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await sleep(50);
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === "page");
    if (!target) await sleep(100);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  let id = 0;
  const waiting = new Map(), listeners = [];
  ws.onmessage = m => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) listeners.forEach(l => l(msg));
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    waiting.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params }));
  });

  const errors = [];
  listeners.push(m => {
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  });
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Network.enable");

  const page = {
    send, errors,
    async ev(expression) {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error("Erreur dans la page : " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      return r.result.value;
    },
    async goto(url) {
      const loaded = new Promise(r => listeners.push(function l(m) { if (m.method === "Page.loadEventFired") { listeners.splice(listeners.indexOf(l), 1); r(); } }));
      await send("Page.navigate", { url });
      await loaded;
    },
    async reload() {
      const loaded = new Promise(r => listeners.push(function l(m) { if (m.method === "Page.loadEventFired") { listeners.splice(listeners.indexOf(l), 1); r(); } }));
      await send("Page.reload", { ignoreCache: true });
      await loaded;
    },
    type: text => send("Input.insertText", { text }),
    async key(name) {
      const k = { Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }, Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " }, ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
        ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 }, ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 } }[name];
      await send("Input.dispatchKeyEvent", { type: "keyDown", ...k });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...k, text: undefined });
    },
    // Toucher du doigt le centre d'un élément (sélecteur CSS).
    async tap(selector) {
      const box = await page.ev(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: box.y }] });
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
    // Glisser à la souris depuis le centre d'un élément, de (dx, dy) pixels, en plusieurs pas.
    async drag(selector, dx, dy) {
      const b = await page.ev(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: b.x, y: b.y, button: "left", clickCount: 1 });
      for (let i = 1; i <= 6; i++) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: b.x + dx * i / 6, y: b.y + dy * i / 6, button: "left", buttons: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x + dx, y: b.y + dy, button: "left", clickCount: 1 });
    },
    async waitFor(expression, what = expression, timeout = 8000) {
      const end = Date.now() + timeout;
      for (;;) {
        const v = await page.ev(expression);
        if (v) return v;
        if (Date.now() > end) throw new Error("Attente trop longue : " + what);
        await sleep(50);
      }
    },
    async screenshot(file) {
      const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    },
    close: async () => { try { ws.close(); } catch (e) {} proc.kill(); await sleep(300); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} },
  };
  return page;
}

module.exports = { startServer, sessionCookie, setKey, launchChrome, findChrome, sleep };
