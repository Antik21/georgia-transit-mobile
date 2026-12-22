import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { policyTranslations } from "../landing/privacy-locales.js";
import { cityOverviewLanguage, cityPagePath, commonPageLanguage, translations } from "../landing/locales.js";
import { borjomiCityPage, borjomiTripPage, borjomiTripPath, borjomiTrips } from "./borjomi-trips.mjs";
import { renderZugdidiTrips, zugdidiTripPage, zugdidiTripPath, zugdidiTrips } from "./zugdidi-trips.mjs";
import { kutaisiTripPage, kutaisiTripPath, kutaisiTrips, renderKutaisiTrips } from "./kutaisi-trips.mjs";
import { hasTripPage, renderTrips, routePage, tripNumbers, tripPath } from "./batumi-trips.mjs";
import { batumiQuestions } from "./batumi-questions.mjs";
import { routeGuide } from "./landing-route-guide.mjs";
import { cityCopy } from "./landing-city-copy.mjs";

const site = "https://www.geotransit.com.ge";
const landing = new URL("../landing/", import.meta.url);
const source = readFileSync(new URL("index.html", landing), "utf8");
const googlePlayHref = source.match(/href="(https:\/\/play\.google\.com\/store\/apps\/details\?[^"]+)"/)?.[1];
if (!googlePlayHref) throw new Error("Missing Google Play link in landing/index.html");
const check = process.argv.includes("--check");
const languageLabels = Object.fromEntries(
  [...source.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)]
    .map(([, language, label]) => [language, label]),
);
const languages = Object.keys(languageLabels);
const commonLanguages = languages.filter(language => commonPageLanguage(language) === language);
const cities = ["batumi", "kutaisi", "borjomi", "zugdidi"];
const cityScreens = {
  borjomi: [{ asset: "borjomi-routes" }],
  batumi: [
    { platform: "android", asset: "mobile-live-map", altKey: "altLiveMap" },
    { platform: "ios", asset: "mobile-planner", altKey: "altPlanner" },
  ],
  kutaisi: [{ platform: "android", asset: "mobile-kutaisi-schedule" }],
  zugdidi: [{ platform: "ios", asset: "mobile-zugdidi-map" }],
};
const pages = Object.fromEntries(
  languages.map(language => [language, language === "en" ? "/" : `/${language.toLowerCase()}.html`]),
);

function guidePaths(city, pathFor, hasPage = () => true) {
  const supported = (city === "batumi" ? languages : commonLanguages).filter(hasPage);
  return Object.fromEntries(supported.map(language => [language, pathFor(language)]));
}

function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
}

// English opens the visitor's saved language unless the link names it.
function homePath(language) {
  return language === "en" ? "/?lang=en" : pages[language];
}

function breadcrumbs(items) {
  const list = {
    "@context": "https://schema.org", "@type": "BreadcrumbList",
    itemListElement: items.map(([name, path], index) =>
      ({ "@type": "ListItem", position: index + 1, name, item: site + path })),
  };
  return `<script type="application/ld+json">${JSON.stringify(list).replaceAll("<", "\\u003c")}</script>`;
}

function searchTags(path, paths) {
  const canonical = site + path;
  const alternates = Object.keys(paths).length > 1 ? [
    ...Object.entries(paths).map(([language, href]) =>
      `<link rel="alternate" hreflang="${language}" href="${site}${href}">`,
    ),
    `<link rel="alternate" hreflang="x-default" href="${site}${paths.en}">`,
  ] : [];
  return [
    `<link rel="canonical" href="${canonical}">`,
    `<meta property="og:url" content="${canonical}">`,
    ...alternates,
  ];
}

function renderPage(language) {
  const copy = translations[language];
  const text = (key) => {
    if (!Object.hasOwn(copy, key)) throw new Error(`Missing ${language} translation for ${key}`);
    return escapeHtml(copy[key]);
  };
  const seoTags = searchTags(pages[language], pages);
  if (language === "en") {
    const website = { "@context": "https://schema.org", "@type": "WebSite", name: "Georgia Transit", url: site + "/" };
    seoTags.push(`<script type="application/ld+json">${JSON.stringify(website)}</script>`);
  }

  return source
    .replace(/<!-- seo -->[\s\S]*?<!-- \/seo -->/, `<!-- seo -->\n  ${seoTags.join("\n  ")}\n  <!-- /seo -->`)
    .replace(/\n  <meta name="(?:google-site-verification|yandex-verification|msvalidate\.01)"[^>]*>/g,
      tag => language === "en" ? tag : "")
    .replace('<html lang="en">', `<html lang="${language}"${language === "ar" ? ' dir="rtl"' : ""}>`)
    .replace(/<title>[^<]*<\/title>/, `<title>${text("pageTitle")}</title>`)
    .replace(/(data-i18n="(\w+)"[^>]*>)[^<]*(<\/)/g,
      (_, start, key, end) => start + text(key) + end)
    .replace(/(aria-label|alt)="[^"]*" (data-i18n-(?:aria|alt)="(\w+)")/g,
      (_, attribute, annotation, key) => `${attribute}="${text(key)}" ${annotation}`)
    .replace(/(data-i18n-content="(\w+)") content="[^"]*"/g,
      (_, annotation, key) => `${annotation} content="${text(key)}"`)
    .replace('lang="en" selected', 'lang="en"')
    .replace(`<option value="${language}" lang="${language}"`, `<option value="${language}" lang="${language}" selected`)
    .replace(/href="[^"]*" data-city-link="(\w+)"/g, (_, city) => {
      const targetLanguage = cityOverviewLanguage(city, language);
      const alternate = targetLanguage === language ? "" : ` hreflang="${targetLanguage}"`;
      return `href="${cityPagePath(city, targetLanguage)}" data-city-link="${city}"${alternate}`;
    })
    .replace('href="/privacy.html"', `href="${cityPagePath("privacy", commonPageLanguage(language))}"`);
}

function phone(platform, asset, alt) {
  const height = platform === "ios" ? 1957 : 2000;
  return `<figure class="phone phone--${platform}">
          <div class="phone__screen">
            <img src="/assets/screens/${asset}.webp" width="900" height="${height}" alt="${escapeHtml(alt)}">
          </div>
        </figure>`;
}

function renderCity(city, language, paths) {
  if (city === "borjomi") return guideShell(city, language, paths, borjomiCityPage(language, escapeHtml));
  const { heading, title, description, intro, sections, imageAlt, serviceLink, quickLinks } = cityCopy[language][city];
  const copy = translations[language];
  const esc = escapeHtml;
  const screens = cityScreens[city];
  const guide = routeGuide(city, language, esc, quickLinks ? "10" : undefined);
  const androidButton = city === "batumi"
    ? `\n            <a class="button city-guide__cta" href="${googlePlayHref}" data-analytics-platform="android">${esc(copy.linkAndroid)}</a>`
    : "";
  const illustrations = screens.map(({ platform, asset, altKey }) =>
    phone(platform, asset, altKey ? copy[altKey] : imageAlt),
  ).join("\n          ");
  const guideSections = sections.map(([name, body, mapLabel], index) => `<section aria-labelledby="guide-${index}">
        <h2 id="guide-${index}">${esc(name)}</h2>
        <p>${esc(body)}</p>${index === 0 && serviceLink
          ? `\n        <a href="https://kutaisi-bus.msplus.ge/">${esc(serviceLink)}</a>` : ""}${mapLabel
          ? `\n        <a href="${guide.map}" data-analytics-platform="web">${esc(mapLabel)}</a>` : ""}
      </section>`).join("\n      ");
  const trips = { batumi: renderTrips, kutaisi: renderKutaisiTrips, zugdidi: renderZugdidiTrips }[city]?.(language, esc);
  const guideBlocks = quickLinks ? [guide?.html, trips] : [trips, guide?.html];
  const quickNavigation = quickLinks ? `
          <nav class="guide-jumps" aria-label="${esc(quickLinks.label)}">
            <a href="#batumi-routes">${esc(quickLinks.routes)}</a>
            ${quickLinks.schedule ? `<a href="#guide-1">${esc(quickLinks.schedule)}</a>\n            ` : ""}<a href="${tripPath("10", language)}#garden">${esc(quickLinks.airport)}</a>
            <a href="#how-to-get">${esc(quickLinks.destinations)}</a>
            <a href="#batumi-fare">${esc(quickLinks.fare)}</a>
          </nav>` : "";
  const main = `<section class="city-hero" data-city="${city}" aria-labelledby="city-title">
      <div class="wrap city-hero__grid">
        <div class="city-hero__copy">
          <h1 id="city-title">${esc(heading)}</h1>
          <p>${esc(intro)}</p>
          <div class="city-hero__actions">
            <a class="button city-guide__cta" href="${guide?.map ?? "https://app.geotransit.com.ge/"}" data-analytics-platform="web">${esc(guide?.button ?? copy.ctaWeb)}</a>${androidButton}
            <a href="https://t.me/geo_transit_bot?startapp" data-analytics-platform="telegram_mini_app">${esc(copy.linkTelegram)}</a>
          </div>${quickNavigation}
        </div>
        <div class="city-hero__screens">
          ${illustrations}
        </div>
      </div>
    </section>
    ${guideBlocks.filter(Boolean).map(block => block + "\n    ").join("")}<div class="wrap city-guide__sections">
      ${guideSections}
    </div>${city === "batumi" && language === "ru" ? `\n    ${batumiQuestions(esc)}` : ""}`;
  return guideShell(city, language, paths, { title, description, main });
}

function guideShell(city, language, paths, { title, description, main, heading }) {
  const copy = translations[language];
  const esc = escapeHtml;
  const siteLanguage = commonPageLanguage(language);
  const home = homePath(language);
  const cityPath = cityPagePath(city, language);
  const trail = [["Georgia Transit", pages[language]], [copy[city], cityPath]];
  if (paths[language] !== cityPath) trail.push([heading ?? title.split(" | ")[0], paths[language]]);
  const direction = language === "ar" ? ' dir="rtl"' : "";
  const cityLanguages = city === "batumi" ? languages : commonLanguages;
  const localeLinks = cityLanguages.map(tag => {
    const href = paths[tag] ?? cityPagePath(city, tag);
    const current = tag === language ? ' aria-current="page"' : "";
    const localeDirection = tag === "ar" ? ' dir="rtl"' : "";
    return `<a href="${href}" lang="${tag}" hreflang="${tag}"${localeDirection} data-analytics-language="${tag}"${current}>${esc(languageLabels[tag])}</a>`;
  }).join("\n        ");
  const relatedLanguage = siteLanguage === language ? "" : ` hreflang="${siteLanguage}"`;
  const related = cities.filter(id => id !== city)
    .map(id => `<a href="${cityPagePath(id, siteLanguage)}"${relatedLanguage}>${esc(copy[id])}</a>`).join("\n        ");
  const shareImage = cityScreens[city][0].asset;

  return `<!doctype html>
<html lang="${language}"${direction}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Georgia Transit">
  <meta property="og:image" content="${site}/assets/screens/${shareImage}.webp">
  ${searchTags(paths[language], paths).join("\n  ")}
  ${breadcrumbs(trail)}
  <link rel="icon" type="image/png" sizes="192x192" href="/assets/brand/icon-192.png">
  <link rel="stylesheet" href="/styles.css">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&amp;family=Noto+Sans+Georgian:wght@400;600;700;800&amp;display=swap">
  <script>
    try {
      const theme = localStorage.getItem("gt-landing-theme");
      if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
    } catch {}
  </script>
</head>
<body class="city-guide" data-analytics-page="city">
  <a class="skip" href="#main">${esc(copy.skip)}</a>
  <header class="topbar">
    <div class="wrap topbar__row">
      <a class="brand" href="${home}" aria-label="Georgia Transit">
        <img src="/assets/brand/icon-192.png" width="40" height="40" alt="">
        <span>Georgia Transit</span>
      </a>
      <a class="city-guide__home" href="${home}#cities">${esc(copy.navCities)}</a>
    </div>
  </header>
  <main id="main">
    ${main}
  </main>
  <footer class="footer">
    <div class="wrap city-guide__footer">
      <nav aria-label="${esc(copy.navCities)}">
        ${related}
      </nav>
      <nav aria-label="${esc(copy.langLabel)}">
        ${localeLinks}
      </nav>
      <div class="city-guide__footer-links">
        <a href="${home}#platforms">Android, iOS</a>
        <a href="${cityPagePath("privacy", siteLanguage)}">${esc(copy.privacy)}</a>
        <button type="button" class="analytics-settings" id="analytics-settings" aria-controls="analytics-choice" aria-expanded="false" hidden>${esc(copy.analyticsSettings)}</button>
      </div>
      <p class="footer__small">${esc(copy.footerNote)}</p>
    </div>
  </footer>
  <script type="module" src="/analytics.js"></script>
</body>
</html>
`;
}

// Dates in the sitemap move only when the page itself changes.
const revisionsUrl = new URL("landing-revisions.json", import.meta.url);
const revisions = existsSync(revisionsUrl) ? JSON.parse(readFileSync(revisionsUrl, "utf8")) : {};
const published = {};
function lastModified(path) {
  const { hash } = published[path];
  if (revisions[path]?.hash !== hash) {
    if (check) throw new Error(`${path} has no current revision. Run node tools/build-landing-seo.mjs.`);
    revisions[path] = { hash, date: new Date().toISOString().slice(0, 10) };
  }
  return revisions[path].date;
}

function output(file, content) {
  published[file === "index.html" ? "/" : `/${file}`] = {
    hash: createHash("sha256").update(content).digest("hex").slice(0, 16),
  };
  const url = new URL(file, landing);
  if (!check) {
    writeFileSync(url, content);
  } else if (readFileSync(url, "utf8") !== content) {
    throw new Error(`${file} is out of date. Run node tools/build-landing-seo.mjs.`);
  }
}

for (const language of languages) {
  const file = language === "en" ? "index.html" : pages[language].slice(1);
  // The English source doubles as the published page.
  output(file, renderPage(language));
}

const privacySource = readFileSync(new URL("privacy.html", landing), "utf8");
const privacyPaths = Object.fromEntries(commonLanguages.map(lang => [lang, cityPagePath("privacy", lang)]));
for (const [lang, path] of Object.entries(privacyPaths)) {
  const seo = searchTags(path, privacyPaths).join("\n  ");
  let policy = privacySource.replace(/<!-- seo -->[\s\S]*?<!-- \/seo -->/, `<!-- seo -->\n  ${seo}\n  <!-- /seo -->`);
  if (lang !== "en") {
    const copy = policyTranslations[lang];
    policy = policy.replace('<html lang="en">', `<html lang="${lang}">`)
      .replace(/<title>.*?<\/title>/, `<title>${escapeHtml(copy.title)} | Georgia Transit</title>`)
      .replace(/(<meta name="description" content=")[^"]*"/, `$1${escapeHtml(copy.intro)}"`)
      .replace(/(data-policy-text="(\w+)"[^>]*>)[^<]*/g, (_, tag, key) => tag + escapeHtml(copy[key]))
      .replaceAll("./?lang=en", pages[lang]);
  }
  output(path.slice(1), policy);
}
const sitemapPaths = [...Object.values(pages), ...Object.values(privacyPaths)];
for (const city of cities) {
  const paths = guidePaths(city, language => cityPagePath(city, language));
  for (const [language, path] of Object.entries(paths)) {
    output(path.slice(1), renderCity(city, language, paths));
    sitemapPaths.push(path);
  }
}
for (const [city, trips, pathFor, pageFor, hasPage = () => true] of [
  ["borjomi", borjomiTrips, borjomiTripPath, borjomiTripPage],
  ["batumi", tripNumbers, tripPath, routePage, hasTripPage],
  ["zugdidi", zugdidiTrips, zugdidiTripPath, zugdidiTripPage],
  ["kutaisi", kutaisiTrips, kutaisiTripPath, kutaisiTripPage],
]) {
  for (const trip of trips) {
    const paths = guidePaths(city, language => pathFor(trip, language), language => hasPage(trip, language));
    for (const [language, path] of Object.entries(paths)) {
      output(path.slice(1), guideShell(city, language, paths, pageFor(trip, language, escapeHtml)));
      sitemapPaths.push(path);
    }
  }
}
output("sitemap.xml", [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...sitemapPaths.map(path => `  <url><loc>${site}${path}</loc><lastmod>${lastModified(path)}</lastmod></url>`),
  "</urlset>",
  "",
].join("\n"));
output("robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${site}/sitemap.xml\n`);
if (!check) {
  const current = Object.fromEntries(sitemapPaths.map(path => [path, revisions[path]]));
  writeFileSync(revisionsUrl, `{\n${Object.entries(current).map(([path, revision]) => `  ${JSON.stringify(path)}: ${JSON.stringify(revision)}`).join(",\n")}\n}\n`);
}
