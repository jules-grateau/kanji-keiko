// Chargé seulement par les tests (node -r test/redirect-fetch.js server.js) : ce qui part vers api.wanikani.com
// est envoyé au faux WaniKani dont l'adresse est dans FAKE_WK_URL. Rien d'autre n'est changé dans le serveur.
const BASE = "https://api.wanikani.com/v2/";
const realFetch = globalThis.fetch;
if (!process.env.FAKE_WK_URL) throw new Error("FAKE_WK_URL manquant");
globalThis.fetch = (url, options) => {
  const u = String(url);
  return realFetch(u.startsWith(BASE) ? process.env.FAKE_WK_URL + u.slice(BASE.length) : url, options);
};
