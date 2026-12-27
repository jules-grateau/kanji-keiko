// Panneau « Clé API » des Réglages : créer, remplacer ou supprimer la clé qui permet à un autre programme
// de lire la progression (GET /api/v1/progress, voir server.js). Le serveur n'en garde que l'empreinte :
// la clé n'est affichée qu'une fois, juste après sa création.

let apiKeyInfo;   // undefined = pas encore chargé ; null = pas de clé ; { created, used }

const apiKeyDate = t => new Date(t).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

function renderApiKeyPanel() {
  const has = !!apiKeyInfo;
  $("apiKeyState").textContent = apiKeyInfo === undefined ? "Chargement…"
    : !has ? "Aucune clé pour l'instant."
    : `Clé créée le ${apiKeyDate(apiKeyInfo.created)}`
      + (apiKeyInfo.used ? `, utilisée pour la dernière fois le ${apiKeyDate(apiKeyInfo.used)}.` : ", jamais utilisée.");
  $("apiKeyCreate").textContent = has ? "Remplacer la clé" : "Créer une clé";
  setHidden("apiKeyRevoke", !has);
}

function apiKeyError(msg) {
  $("apiKeyError").textContent = msg || "";
  setHidden("apiKeyError", !msg);
}

async function apiKeyRequest(method) {
  apiKeyError("");
  try {
    const res = await fetch("api/key", { method });
    if (!res.ok) throw new Error();
    const body = await res.json();
    apiKeyInfo = body.key;
    renderApiKeyPanel();
    return body;
  } catch (e) {
    apiKeyError("Le serveur ne répond pas : réessaie quand tu auras du réseau.");
    return null;
  }
}

function hideNewApiKey() {
  $("apiKeySecret").value = "";
  setHidden("apiKeyNew", true);
}

async function createApiKey() {
  if (apiKeyInfo && !confirm("Remplacer la clé ? Les programmes qui utilisent l'ancienne n'auront plus accès.")) return;
  const body = await apiKeyRequest("POST");
  if (!body) return;
  $("apiKeySecret").value = body.secret;
  setHidden("apiKeyNew", false);
  $("apiKeySecret").select();
}

async function revokeApiKey() {
  if (!confirm("Supprimer la clé ? Les programmes qui l'utilisent n'auront plus accès.")) return;
  if (await apiKeyRequest("DELETE")) hideNewApiKey();
}

async function copyApiKey() {
  try { await navigator.clipboard.writeText($("apiKeySecret").value); showToast("Clé copiée.", null, 2500); }
  catch (e) { $("apiKeySecret").select(); }
}

// Appelé à chaque ouverture des Réglages (settings-screen.js).
function openApiKeyPanel() {
  hideNewApiKey();
  apiKeyError("");
  renderApiKeyPanel();
  apiKeyRequest("GET");
}

function initApiKey() {
  $("apiKeyCreate").onclick = createApiKey;
  $("apiKeyRevoke").onclick = revokeApiKey;
  $("apiKeyCopy").onclick = copyApiKey;
}
