# 漢字稽古 · kanji-keiko

Entraînement à l'écriture des kanji (JLPT N5 → N1) avec répétition espacée,
et un petit serveur Node sans dépendance pour synchroniser la progression entre appareils.
Chaque utilisateur se connecte avec son compte Google : aucun mot de passe à gérer.

## Lancer

Copie `.env.example` en `.env` et mets-y ton `GOOGLE_CLIENT_ID`, puis :

```sh
npm start                  # http://localhost:3000 (Node 22.9+, aucune dépendance à installer)
# ou
docker compose up -d
```

L’application s’ouvre sur un écran de connexion Google : il faut être connecté pour l’utiliser.

### Créer l’ID client Google (une fois)

1. [Google Cloud Console](https://console.cloud.google.com/) → crée un projet.
2. *API et services → Écran de consentement OAuth* : type « Externe », renseigne le nom de l’app et ton email.
3. *Identifiants → Créer des identifiants → ID client OAuth* → type « Application Web ».
4. *Origines JavaScript autorisées* : `https://ton-domaine`, et pour tester en local `http://localhost` **et** `http://localhost:3000`.
5. Copie l’ID client dans `GOOGLE_CLIENT_ID`.

Pas besoin de « secret client » : le serveur vérifie seulement la signature des jetons Google.

### Variables d’environnement

| Variable | Rôle |
|---|---|
| `GOOGLE_CLIENT_ID` | obligatoire |
| `DATA_DIR` | dossier des données (défaut `./data`) : un fichier par utilisateur dans `users/` |
| `SESSION_SECRET` | clé des cookies de session ; générée et gardée dans `DATA_DIR` si absente |
| `COOKIE_SECURE=0` | à mettre seulement si tu sers la page en HTTP sur autre chose que localhost |
| `HOST`, `PORT` | défaut `127.0.0.1:3000` |

## Reviews WaniKani

L'écran **Reviews WaniKani** (panneau sur l'accueil, ou menu du compte) fait tes reviews et tes leçons WaniKani, de deux façons :

- **au clavier** : plusieurs cartes à la fois, sens et lecture à taper sur la même carte (le verdict ne s'affiche qu'une fois
  les deux répondus, pour que l'un n'aide pas l'autre) ; une carte ratée revient quelques cartes plus loin ; Échap annule
  la dernière réponse (une réponse fausse d'abord). Chaque carte partie reste dans la bande « Dernières cartes », d'où l'on
  ouvre sa fiche ;
- **en glissant** (téléphone) : une carte par question, sens ou lecture ; on touche pour voir la réponse, puis à droite
  c'est bon, à gauche c'est une faute (comptée sur cette question), vers le haut la fiche de l'item ; ↶ annule le dernier choix.

La fiche reprend celle de WaniKani (sens, lectures, composants, moyens mnémotechniques et indices, tes synonymes et notes,
exemples) ; en glissant, ce qui touche une question pas encore passée y reste caché. Au départ : un choix par écran
(reviews ou leçons, mode, combien, ordre), puis un résumé « comme la dernière fois ».
Chaque item terminé est envoyé à WaniKani comme une vraie review ; la démo (sans WaniKani) n'envoie rien.

**Son** : la prononciation des mots (fichiers audio de WaniKani, voix d'homme et de femme en alternance) part toute seule
quand la lecture d'un mot est jugée, quand sa carte lecture est retournée et à l'arrivée sur la fiche d'un mot en leçon ;
🔊 pour réécouter, « Son » / « Muet » en séance (retenu sur l'appareil). Les fichiers sont lus directement chez WaniKani, sans clé.

**Leçons** : chaque item nouveau est présenté par sa fiche complète, l'un après l'autre (boutons, ← →, ou glisser), dans
l'ordre de WaniKani ; puis un quiz sur ces items, dans le mode choisi. Une erreur fait revenir la carte et ne compte pour
rien. Chaque item réussi est commencé sur WaniKani (il passe en Apprentice 1) : ça ne s'annule pas.
Indépendant de la progression d'écriture.

Il utilise la clé de **Réglages → WaniKani** (celle des radicaux et mnémos, gardée avec le compte) : chacun ses reviews,
rien à configurer sur le serveur. La clé doit avoir les permissions **reviews:create** (reviews) et **assignments:start** (leçons)
([wanikani.com → Settings → API Tokens](https://www.wanikani.com/settings/personal_access_tokens)). WaniKani ne permet pas de lire
les permissions d'une clé : avant la séance, le serveur fait l'action sur l'assignment 0, qui n'existe pas
(rien n'est enregistré) ; refusée pour cause de permission, l'écran le dit et ne lance pas de séance.
Sans clé, l'écran l'explique et seule la démo marche.

Pour les reviews, le navigateur n'appelle pas WaniKani : il passe par `/api/wk/…`, et le serveur appelle `https://api.wanikani.com/v2/`
avec la clé lue dans les réglages du compte, sans transmettre `Origin`, `Referer` ni cookies ([src/wanikani.js](src/wanikani.js)).
Ce n'est pas un proxy ouvert : routes réservées aux utilisateurs connectés, hôte fixe, liste blanche
(GET `user`, `assignments`, `assignments/:id`, `subjects`, `study_materials` ; POST `reviews` avec seulement
`assignment_id` et les deux nombres d'erreurs ; PUT `assignments/:id/start` avec un corps vide), limite de 60 requêtes/min par clé respectée, subjects gardés en mémoire.

Chaque résultat attend dans le navigateur (localStorage) jusqu'à ce que WaniKani l'ait enregistré, même après un rechargement.
Le nombre enregistré / en attente / refusé est toujours affiché ; un refus montre le motif exact donné par WaniKani.

## Lire

De vrais textes (livres d'Aozora Bunko, contes de Storybooks Japan, articles de Wikipédia), choisis selon les mots connus :
ceux des leçons WaniKani déjà faites, et ceux marqués « Je connais ce mot ». Furigana seulement sur les autres.

Les textes ne sont pas dans ce dépôt mais dans [kanji-keiko-textes](https://github.com/jules-grateau/kanji-keiko-textes).
Au démarrage, le serveur y télécharge l'index (les mots de chaque passage) ; il télécharge un texte la première fois
qu'on l'ouvre. Tout est gardé dans `DATA_DIR/texts` ([src/texts.js](src/texts.js)). L'appli garde les textes ouverts et
ceux de « Préparer du hors ligne », pour lire et chercher sans réseau.

Mettre à jour les textes : [scripts/build-texts.js](scripts/build-texts.js), pousser dans kanji-keiko-textes, puis mettre
le numéro du nouveau commit dans `TEXTS_URL` ([src/config.js](src/config.js)).

## Tests

```sh
npm test
```

Sans dépendance (`node --test`). Aucun test ne parle au vrai WaniKani : un faux WaniKani local ([test/fake-wanikani.js](test/fake-wanikani.js))
le remplace, y compris ses refus (401, 403, 422, 429, coupure réseau). Les tests de la page ([test/browser.test.js](test/browser.test.js))
pilotent Chrome ou Edge sans fenêtre ; s'ils ne le trouvent pas, ils sont sautés (`CHROME_PATH` pour l'indiquer).

## API (clé API)

Un autre programme (par exemple nihongo-dashboard) peut lire la progression d'un utilisateur, en lecture seule.
L'utilisateur crée sa clé dans **Réglages → Clé API** : elle n'est affichée qu'une fois. Le serveur n'en garde que
l'empreinte SHA-256, dans `DATA_DIR/api-keys.json`. Une clé par compte : en créer une nouvelle remplace l'ancienne.

```sh
curl -H "Authorization: Bearer kk_…" https://adresse-de-kanji-keiko/api/v1/progress
```

Réponse : `{ srs, intro, days, notes, settings, t }`, au format décrit en tête de [src/store.js](src/store.js).
`settings` ne contient jamais la clé WaniKani. Clé absente, invalide ou supprimée : `401`.

## Déploiement

Automatique à chaque push sur `main` qui touche le serveur (`server.js`, `src/`, `public/`, `Dockerfile`…) ([.github/workflows/deploy.yml](.github/workflows/deploy.yml)) :
l'image est construite et envoyée sur Docker Hub (`julesgrateau/kanji-keiko:latest` + un tag par commit),
puis le VPS est mis à jour par SSH avec [deploy/update-vps.sh](deploy/update-vps.sh)
(`docker compose pull` puis `up -d` du seul service `kanji-keiko`, le compose du VPS contenant d'autres applications, et attente du healthcheck). Le résultat ✓/❌ s'affiche à côté du commit sur GitHub ;
l'onglet *Actions* permet aussi de relancer un déploiement (*Run workflow*).

Sur le VPS, le `docker-compose.yml` doit utiliser l'image publiée (`image: julesgrateau/kanji-keiko:latest`, sans `build:`).

### Réglages (une fois)

GitHub → *Settings → Secrets and variables → Actions → New repository secret* :

| Secret | Contenu |
|---|---|
| `DOCKERHUB_USERNAME` | `julesgrateau` |
| `DOCKERHUB_TOKEN` | jeton Docker Hub (*Account settings → Personal access tokens*, droits *Read & Write*) |
| `VPS_HOST` | IP ou domaine du VPS |
| `VPS_USER` | utilisateur SSH |
| `VPS_PORT` | port SSH (facultatif, 22 par défaut) |
| `VPS_DIR` | dossier du `docker-compose.yml` sur le VPS |
| `VPS_SSH_KEY` | clé privée SSH dédiée au déploiement (`ssh-keygen -t ed25519 -N "" -f kanji_deploy_key`) |
| `VPS_KNOWN_HOSTS` | sortie de `ssh-keyscan -p <port> <hôte>` (empêche de se connecter à un faux serveur) |

Sur le VPS, ajoute la clé publique à `~/.ssh/authorized_keys` de `VPS_USER`, précédée de `restrict `
(pas de tunnel ni de terminal). Cet utilisateur doit pouvoir lancer `docker` sans mot de passe :
le plus simple est `sudo usermod -aG docker <utilisateur>` (puis se reconnecter).

Revenir à une version précédente : sur le VPS, mettre `image: julesgrateau/kanji-keiko:<id du commit>` puis `docker compose up -d`.

## Structure

```
server.js            point d'entrée : routes HTTP
src/
  config.js          variables d'environnement
  google.js          vérification des jetons « Se connecter avec Google »
  session.js         cookie de session signé
  store.js           un fichier JSON par utilisateur, fusion des données
  apikeys.js         clés API (empreintes seulement) pour GET /api/v1/progress
  texts.js           « Lire » : recherche dans les textes, et textes à la demande
  wanikani.js        relais vers l'API WaniKani pour les reviews (clé WaniKani du compte)
  http.js            réponses, lecture du corps, fichiers statiques

public/
  index.html         structure de la page
  css/style.css
  css/wk-reviews.css styles de l'écran « Reviews WaniKani » (tout est préfixé wkr-)
  data/kanji.js      liste des kanji (une ligne par kanji, format décrit en tête)
  data/strokes.js    tracés SVG de l'ordre des traits
  data/kana.js       tracés des hiragana et katakana (scripts/build-kana.js)
  js/
    util.js          helpers ($, échappement, localStorage, kana)
    kanji.js         accès aux données, noms des composants, astuces
    srs.js           progression et répétition espacée
    sync.js          connexion Google, synchro, export/import
    home.js          écran d'accueil
    pad.js           zone de dessin
    stroke-order.js  animation de l'ordre des traits
    session.js       déroulé d'une session
    similar.js       kanji similaires : confusions, côte à côte, quiz
    reading.js       « Lire » : vrais textes selon les mots connus
    known-words.js   « Lire » : mots connus et choix d'un extrait, aussi utilisé par le serveur
    write-words.js   écrire les mots des leçons WaniKani, avant le quiz
    kana.js          révision libre des hiragana et katakana (sans SRS)
    wanikani.js      clé WaniKani (Réglages) ; radicaux et mnémos WaniKani sur les cartes d'écriture
    wk-reviews.js    écran « Reviews WaniKani » (par le serveur, avec la même clé)
    vendor/wanakana.min.js   WanaKana (MIT) : romaji → kana
    main.js          démarrage

test/                npm test : relais, serveur, et la page dans Chrome sans fenêtre, contre un faux WaniKani
```

Les scripts du navigateur sont des scripts classiques qui partagent leurs variables globales :
l'ordre des `<script>` dans `index.html` compte.
