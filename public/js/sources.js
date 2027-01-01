// Sources des données et licences : la ligne « Sources » sous chaque carte et la page « Sources et licences ».
// Tout est décrit ici, une seule fois.
//
// data/kanji.js, origins.js et words.js sont générés par scripts/build-data.js, qui télécharge chaque source ci-dessous ;
// data/strokes.js et data/kana.js (scripts/build-kana.js) viennent de KanjiVG. L'en-tête de chaque fichier de données détaille colonne par colonne.

const SOURCES = {
  kanjidic: {
    name: "KANJIDIC", short: "KANJIDIC",
    author: "Electronic Dictionary Research and Development Group (EDRDG)",
    license: "CC BY-SA 4.0", licenseUrl: "https://www.edrdg.org/edrdg/licence.html",
    url: "https://www.edrdg.org/wiki/index.php/KANJIDIC_Project",
    used: "sens, lectures on / kun ; nom des composants qui sont des kanji",
  },
  kanjivg: {
    name: "KanjiVG", short: "KanjiVG",
    author: "Ulrich Apel et les contributeurs de KanjiVG",
    license: "CC BY-SA 3.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/3.0/deed.fr",
    url: "https://kanjivg.tagaini.net/",
    used: "tracés et ordre des traits (animation, trait par trait, kanji ou kana affiché sur ton dessin), nombre de traits, "
      + "découpe d'un kanji en kanji plus simples (働 = 人 + 動), et le kanji 書 de l'icône de l'appli",
  },
  jlpt: {
    name: "Listes JLPT de Jonathan Waller", short: "J. Waller",
    author: "Jonathan Waller (tanos.co.uk)",
    license: "non précisée",
    url: "http://www.tanos.co.uk/jlpt/",
    used: "niveau JLPT (N5 à N1) de chaque kanji ; mots courants : priorité aux mots des listes de vocabulaire "
      + "JLPT (mises en CSV par open-anki-jlpt-decks, MIT) ; « Lire » : niveau des mots et niveau estimé des textes",
  },
  jmdict: {
    name: "JMdict", short: "JMdict",
    author: "Electronic Dictionary Research and Development Group (EDRDG)",
    license: "CC BY-SA 4.0", licenseUrl: "https://www.edrdg.org/edrdg/licence.html",
    url: "https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project",
    used: "mots courants de chaque kanji : écriture, lecture, sens anglais et fréquence ; sens des mots touchés dans « Lire »",
  },
  jmdictFurigana: {
    name: "JmdictFurigana", short: "JmdictFurigana",
    author: "Doublevil",
    license: "CC BY-SA 4.0", licenseUrl: "https://github.com/Doublevil/JmdictFurigana#license",
    url: "https://github.com/Doublevil/JmdictFurigana",
    used: "furigana des mots courants, kanji par kanji (夏休み = なつ・やす・み)",
  },
  wiktionary: {
    name: "Wiktionary — Glyph origin", short: "Wiktionary",
    author: "Les contributeurs du Wiktionary anglais",
    license: "CC BY-SA 4.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/deed.fr",
    url: "https://en.wiktionary.org/",
    used: "origine de chaque kanji (pictogramme, idéogramme composé, idéophonogramme…) et ses éléments. "
      + "Les explications sont traduites et résumées en français pour l'appli",
  },
  unicode: {
    name: "Unicode — noms des radicaux", short: "Unicode",
    author: "Unicode Consortium (UnicodeData.txt, EquivalentUnifiedIdeograph.txt)",
    license: "Licence Unicode (libre)", licenseUrl: "https://www.unicode.org/license.txt",
    url: "https://www.unicode.org/charts/PDF/U2F00.pdf",
    used: "nom des composants qui sont des radicaux (氵 « water », 辶 « walk »…). "
      + "Quelques éléments (𠂉, マ…) n'ont pas de nom officiel : aucun nom n'est inventé",
  },
  kanjium: {
    name: "Kanjium", short: "Kanjium",
    author: "mifunetoshiro",
    license: "CC BY-SA 4.0", licenseUrl: "https://github.com/mifunetoshiro/kanjium#license",
    url: "https://github.com/mifunetoshiro/kanjium",
    used: "composant phonétique et sa lecture (famille phonétique calculée à partir de lui) ; "
      + "kanji à ne pas confondre, liste faite à la main (lookalikes)",
  },
  yencken: {
    name: "Kanji confusion datasets — Lars Yencken", short: "Yencken",
    author: "Lars Yencken (2010), « Orthographic support for passing the reading hurdle in Japanese », thèse, Univ. de Melbourne",
    license: "CC BY 3.0", licenseUrl: "https://creativecommons.org/licenses/by/3.0/deed.fr",
    url: "https://lars.yencken.org/datasets/kanji-confusion",
    used: "kanji à ne pas confondre quand Kanjium n'en donne pas : les plus proches par le tracé "
      + "(distance d'édition des traits), à partir d'un score de 0,7, 3 au plus",
  },
  wanikani: {
    name: "WaniKani", short: "WaniKani",
    author: "Tofugu LLC",
    license: "contenu © Tofugu, rien n'est repris dans l'appli : avec ta clé API, ton navigateur le télécharge "
      + "sur api.wanikani.com et le garde pour toi seul (cache de ce navigateur)",
    url: "https://www.wanikani.com/",
    used: "sans clé : savoir si le kanji a une page WaniKani, pour le lien « WaniKani ↗ ». Avec ta clé (Réglages) : "
      + "radicaux, moyens mnémotechniques et indices de chaque kanji, mots qui le contiennent et ton étape WaniKani sur chacun. "
      + "Reviews WaniKani (avec ta clé) : tes reviews, lues et enregistrées sur WaniKani à travers le serveur, "
      + "qui garde les items en mémoire quelques heures sans les écrire nulle part",
  },
  wanakana: {
    name: "WanaKana", short: "WanaKana",
    author: "WaniKani Community Github",
    license: "MIT", licenseUrl: "https://github.com/WaniKani/WanaKana/blob/master/LICENSE",
    url: "https://github.com/WaniKani/WanaKana",
    used: "reviews WaniKani : conversion du romaji tapé en kana (js/vendor/wanakana.min.js)",
  },
  aozora: {
    name: "Aozora Bunko (青空文庫)", short: "Aozora Bunko",
    author: "Les bénévoles d'Aozora Bunko ; auteur et traducteur indiqués sur chaque texte",
    license: "œuvres du domaine public ; catalogue CC BY 4.0", licenseUrl: "https://www.aozora.gr.jp/guide/kijyunn.html",
    url: "https://www.aozora.gr.jp/",
    used: "« Lire » : livres pour la jeunesse, romans et nouvelles en orthographe moderne, texte intégral et furigana du livre",
  },
  storybooks: {
    name: "Storybooks Japan (Global Storybooks)", short: "Storybooks Japan",
    author: "African Storybook et les traducteurs de Storybooks Japan ; noms indiqués sur chaque conte",
    license: "CC BY 3.0 ou 4.0, indiquée sur chaque conte", licenseUrl: "https://creativecommons.org/licenses/by/4.0/deed.fr",
    url: "https://global-asp.github.io/storybooks-japan/",
    used: "« Lire » : contes courts traduits en japonais. Seuls ceux sous CC BY sont repris ; furigana ajoutés",
  },
  wikipedia: {
    name: "Wikipédia en japonais", short: "Wikipédia",
    author: "Les contributeurs de Wikipédia (historique sur la page de chaque article)",
    license: "CC BY-SA 4.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/deed.fr",
    url: "https://ja.wikipedia.org/wiki/Category:秀逸な記事",
    used: "« Lire » : début d'articles « de qualité » ; furigana ajoutés",
  },
  kuromoji: {
    name: "kuromoji.js, dictionnaire IPADIC", short: "kuromoji",
    author: "Takuya Asano ; dictionnaire du Nara Institute of Science and Technology",
    license: "Apache 2.0 ; licence du NAIST pour IPADIC", licenseUrl: "https://github.com/takuyaa/kuromoji.js#license",
    url: "https://github.com/takuyaa/kuromoji.js",
    used: "« Lire » : découpe des textes en mots, et lecture des mots sans furigana dans le livre. C'est automatique : il peut se tromper",
  },
  kanjiData: {
    name: "kanji-data", short: "kanji-data",
    author: "David Gouveia",
    license: "MIT (l'assemblage ; chaque donnée garde la licence de sa source)",
    licenseUrl: "https://github.com/davidluzgouveia/kanji-data/blob/master/LICENSE",
    url: "https://github.com/davidluzgouveia/kanji-data",
    used: "assemble KANJIDIC, les listes JLPT et le niveau WaniKani en un seul fichier",
  },
};

const sourceLink = (key, label) => {
  const s = SOURCES[key];
  return s.url
    ? `${label} <a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.short)} ↗</a>`
    : `${label} ${esc(s.short)}`;
};

// Ligne « Sources » d'une carte : seulement ce que la carte montre. `revealed` : réponse affichée.
function renderCardSources(char, revealed) {
  const k = kanjiInfo(char);
  const parts = [sourceLink("kanjidic", "sens et lectures"), sourceLink("jlpt", "niveau")];
  if (wkWords(char)) parts.push(sourceLink("wanikani", "mots"));
  else if (WORDS[char]) parts.push(sourceLink("jmdict", "mots") + " / " + sourceLink("jmdictFurigana", "").trim());
  if (revealed) {
    parts.push(sourceLink("kanjivg", "ordre des traits"));
    if (wkKanji(char)) parts.push(sourceLink("wanikani", "radicaux et mnémos"));
    else {
      if (!isElementary(k)) parts.push(sourceLink("kanjivg", "découpe") + " / " + sourceLink("unicode", "").trim());
      parts.push(sourceLink("wiktionary", "origine"));
    }
    if (phoneticFamily(k) && k.family) parts.push(sourceLink("kanjium", "famille phonétique"));
    if (k.similar) parts.push(sourceLink("kanjium", "« ne pas confondre »") + " / " + sourceLink("yencken", "").trim());
  }
  showCardSources(parts);
}

function showCardSources(parts) {
  $("cardSources").innerHTML = "Sources : " + parts.join(" · ")
    + ` · <button class="link" data-sources>licences</button>`;
  $("cardSources").querySelector("[data-sources]").onclick = openSourcesPage;
}

// ---------- Page « Sources et licences » ----------

let sourcesReturnTo = "home";

function renderSourcesPage() {
  $("sourcesBody").innerHTML = Object.values(SOURCES).map(s => `
    <div class="panel source">
      <h3>${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.name)} ↗</a>` : esc(s.name)}</h3>
      <dl>
        <dt>Utilisé pour</dt><dd>${esc(s.used)}</dd>
        ${s.author ? `<dt>Auteur</dt><dd>${esc(s.author)}</dd>` : ""}
        ${s.license ? `<dt>Licence</dt><dd>${s.licenseUrl ? `<a href="${esc(s.licenseUrl)}" target="_blank" rel="noopener noreferrer">${esc(s.license)} ↗</a>` : esc(s.license)}</dd>` : ""}
        ${s.doubt ? `<dt>À noter</dt><dd>${esc(s.doubt)}</dd>` : ""}
      </dl>
    </div>`).join("")
    + `<p class="note sources-foot">Le code de l'appli est sous licence MIT. Les données gardent la licence de leur source :
       les données sous CC BY-SA restent sous CC BY-SA, avec mention de leurs auteurs.</p>`;
}

function openSourcesPage() {
  sourcesReturnTo = ["home", "settings", "session", "readScreen"].find(id => !$(id).classList.contains("hide")) || "home";
  renderSourcesPage();
  showScreen("sources");
  window.scrollTo(0, 0);
}

function closeSourcesPage() {
  showScreen(sourcesReturnTo);
  if (sourcesReturnTo === "home") renderHome();
}

function initSources() {
  $("sourcesBack").onclick = closeSourcesPage;
  $("openSources").onclick = openSourcesPage;
}
