// Clés API : permettent à un autre programme (ex. nihongo-dashboard) de lire la progression d'un utilisateur,
// sans session Google. Une clé par utilisateur au plus ; en créer une nouvelle remplace l'ancienne.
//
// On ne garde que l'empreinte SHA-256 de chaque clé (une fuite du fichier ne donne pas les clés),
// dans DATA_DIR/api-keys.json : { empreinte: { user, created, used } }
// La clé elle-même n'est montrée qu'une fois, à sa création.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DATA_DIR } = require("./config");

const FILE = path.join(DATA_DIR, "api-keys.json");
const PREFIX = "kk_";
const USED_SAVE_MS = 10 * 60e3;   // la date de dernière utilisation n'est réécrite sur le disque qu'au plus toutes les 10 min

let keys = {};
try { keys = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) { /* pas encore de clé */ }

const hash = key => crypto.createHash("sha256").update(key).digest("hex");

function save() {
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(keys), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

const entryOf = userId => Object.entries(keys).find(([, k]) => k.user === userId);

// Supprime la clé de l'utilisateur. Renvoie true s'il en avait une.
function revoke(userId, { write = true } = {}) {
  const found = entryOf(userId);
  if (found) { delete keys[found[0]]; if (write) save(); }
  return !!found;
}

// Crée une clé (et supprime l'ancienne). Renvoie la clé en clair : c'est la seule fois qu'elle existe.
function create(userId) {
  revoke(userId, { write: false });
  const key = PREFIX + crypto.randomBytes(32).toString("base64url");
  keys[hash(key)] = { user: userId, created: Date.now(), used: 0 };
  save();
  return key;
}

// Ce qu'on peut montrer de la clé d'un utilisateur, ou null s'il n'en a pas.
function info(userId) {
  const found = entryOf(userId);
  return found ? { created: found[1].created, used: found[1].used } : null;
}

// Identifiant de l'utilisateur à qui appartient cette clé, ou null.
function userOf(key) {
  if (typeof key !== "string" || !key.startsWith(PREFIX) || key.length > 100) return null;
  const entry = keys[hash(key)];
  if (!entry) return null;
  const now = Date.now();
  const writeUsed = now - entry.used > USED_SAVE_MS;
  entry.used = now;
  if (writeUsed) save();
  return entry.user;
}

module.exports = { create, revoke, info, userOf };
