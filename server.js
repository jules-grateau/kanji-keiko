// Serveur minimal sans dépendance : sert la page et stocke la progression de chaque utilisateur.
// Connexion via « Se connecter avec Google » ; aucun mot de passe n'est géré ici.
// Usage : GOOGLE_CLIENT_ID="xxx.apps.googleusercontent.com" node server.js
//
//   GET  /             → l'application (fichiers de public/)
//   GET  /api/config   → ID client Google, pour afficher le bouton de connexion
//   POST /api/login    → { credential } fourni par Google → ouvre une session (cookie)
//   POST /api/logout   → ferme la session
//   GET  /api/me       → utilisateur connecté (401 sinon)
//   GET  /api/state    → progression de l'utilisateur connecté
//   PUT  /api/state    → fusionne la progression envoyée, renvoie le résultat
//   POST /api/texts   → « Lire » : extrait, liste ou lot hors ligne, selon les mots connus (voir src/texts.js)
//   GET  /data/texts/<id>.json → un texte de « Lire » (connecté seulement)
//   GET    /api/key    → la clé API existe-t-elle ? { key: { created, used } | null }
//   POST   /api/key    → crée une clé API (remplace l'ancienne) : { secret } en clair, une seule fois
//   DELETE /api/key    → supprime la clé API
//   GET  /api/wk/status → reviews WaniKani disponibles ? { enabled, reason }
//   GET  /api/wk/v2/…   → relais en lecture vers l'API WaniKani (liste blanche, voir src/wanikani.js)
//   POST /api/wk/v2/reviews → enregistre une review sur WaniKani, avec la clé WaniKani des réglages du compte
//
// API pour d'autres programmes, avec la clé API (en-tête « Authorization: Bearer kk_… ») :
//   GET  /api/v1/progress → progression en lecture seule : srs, intro, days, notes,
//                           settings (sans la clé WaniKani), t
const http = require("http");
const { PORT, HOST, GOOGLE_CLIENT_ID, TEXTS_URL, TEXTS_DIR } = require("./src/config");
const { verifyIdToken } = require("./src/google");
const session = require("./src/session");
const store = require("./src/store");
const apikeys = require("./src/apikeys");
const { send, readJson, serveStatic } = require("./src/http");
const { createWanikani } = require("./src/wanikani");
const { createTexts } = require("./src/texts");

// Reviews WaniKani : avec la clé de Réglages → WaniKani, gardée dans les réglages du compte.
const wanikani = createWanikani({ keyOf: user => (store.getState(user.id).settings || {}).wk || "" });

// « Lire » : ce qui est lu vient de la progression du compte.
const texts = createTexts({ url: TEXTS_URL, dir: TEXTS_DIR, readsOf: user => store.getState(user.id).reads });
texts.load();

// Routes qui ne demandent pas d'être connecté. Renvoie true si la requête a été prise en charge.
function handlePublicApi(req, res, url) {
  if (url === "/api/config" && req.method === "GET") {
    send(res, 200, { googleClientId: GOOGLE_CLIENT_ID });
    return true;
  }
  if (url === "/api/login" && req.method === "POST") {
    readJson(req, res, async body => {
      try {
        const user = await verifyIdToken(body && body.credential);
        session.startSession(res, user);
        send(res, 200, { email: user.email, name: user.name });
      } catch (e) {
        send(res, 401, { error: "connexion Google refusée" });
      }
    });
    return true;
  }
  if (url === "/api/logout" && req.method === "POST") {
    session.endSession(res);
    send(res, 200, { ok: true });
    return true;
  }
  if (url.startsWith("/api/v1/")) {
    handleKeyApi(req, res, url);
    return true;
  }
  return false;
}

// API en lecture seule pour d'autres programmes, authentifiée par une clé API (pas de cookie).
function handleKeyApi(req, res, url) {
  const match = (req.headers.authorization || "").match(/^Bearer\s+(\S+)$/i);
  const userId = match && apikeys.userOf(match[1]);
  if (!userId) return send(res, 401, { error: "clé API absente ou invalide" });

  if (url === "/api/v1/progress") {
    if (req.method !== "GET") return send(res, 405, { error: "méthode non permise" });
    const { srs, intro, days, notes, settings, t } = store.getState(userId);
    // La clé WaniKani est le secret d'un autre service : elle ne sort pas par cette API.
    const { wk, ...publicSettings } = settings || {};
    return send(res, 200, { srs, intro, days, notes, settings: settings ? publicSettings : null, t });
  }
  send(res, 404, { error: "introuvable" });
}

// Routes réservées à un utilisateur connecté.
function handlePrivateApi(req, res, url, user) {
  if (url === "/api/me" && req.method === "GET") return send(res, 200, { email: user.email, name: user.name });

  if (url.startsWith("/api/wk/")) {
    return wanikani.handle(req, res, user, { send, readJson }).catch(e => {
      console.error("Relais WaniKani :", e.message);
      if (!res.headersSent) send(res, 500, { error: "erreur du relais WaniKani" });
    });
  }

  if (url === "/api/state") {
    if (req.method === "GET") return send(res, 200, store.getState(user.id));
    if (req.method === "PUT") {
      return readJson(req, res, body => {
        let state;
        try { state = store.merge(user.id, body); } catch (e) { return send(res, 400, { error: "données invalides" }); }
        send(res, 200, state);
      });
    }
    return send(res, 405, { error: "méthode non permise" });
  }

  if (url === "/api/texts") {
    if (req.method !== "POST") return send(res, 405, { error: "méthode non permise" });
    return readJson(req, res, body => texts.search(user, body, send, res));
  }

  if (url === "/api/key") {
    if (req.method === "GET") return send(res, 200, { key: apikeys.info(user.id) });
    if (req.method === "POST") {
      const secret = apikeys.create(user.id);
      return send(res, 200, { secret, key: apikeys.info(user.id) });
    }
    if (req.method === "DELETE") { apikeys.revoke(user.id); return send(res, 200, { key: null }); }
    return send(res, 405, { error: "méthode non permise" });
  }
  send(res, 404, { error: "introuvable" });
}

http.createServer((req, res) => {
  const url = req.url.split("?")[0];

  if (url.startsWith("/api/")) {
    if (handlePublicApi(req, res, url)) return;
    const user = session.currentUser(req);
    if (!user) return send(res, 401, { error: "non connecté" });
    return handlePrivateApi(req, res, url, user);
  }

  const text = req.method === "GET" && url.match(/^\/data\/texts\/([asw]\d{1,10})\.json$/);
  if (text) return session.currentUser(req) ? texts.sendText(text[1], send, res) : send(res, 401, { error: "non connecté" });

  if (req.method === "GET" && serveStatic(url, res)) return;
  send(res, 404, "introuvable", "text/plain");
}).listen(PORT, HOST, () => console.log(`kanji-keiko sur http://${HOST}:${PORT}`));
