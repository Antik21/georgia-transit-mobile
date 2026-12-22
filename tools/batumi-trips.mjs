import { readFileSync } from "node:fs";
import { cityPagePath } from "../landing/locales.js";
import { byNumber, routeFacts, routeTransfers, russianRoutePage } from "./batumi-route-pages.mjs";

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const routeNames = read("../transitBff/src/main/resources/transit/batumi/route-names.json");
export const batumiRoutes = read("./batumi-routes.json").map(route => ({
  ...route,
  name: { ...routeNames[route.id]?.name, ...route.name },
}));
const stops = Object.values(read("../transitBff/src/main/resources/transit/batumi/stop-names.json"));
const byCode = new Map(stops.map(stop => [stop.code, stop]));
// Stops missing from the bundled names. Two different stops are published under code 1484.
for (const [key, name] of Object.entries({
  "1484-leonidze": "ул. Георгия Леонидзе, 1", 1514: "ул. Жиули Шартавы, 8", 1715: "ул. Жиули Шартавы, 12",
  1716: "ул. Жиули Шартавы", 1717: "ул. Жиули Шартавы, 18А", 1718: "ул. Жиули Шартавы",
  1973: "Ахалшени, церковь Преображения", 1974: "ул. Давида Мамуладзе, 19",
})) if (!byCode.has(key)) byCode.set(key, { code: key.split("-")[0], name: { ru: name } });

// Ordered BFF direction stops checked on 2026-12-22. Each technical direction
// contains both legs, with the turning stop shared by the two lists.
const orders = read("./batumi-route-stop-order.json");
export const tripNumbers = Object.keys(orders).sort(byNumber);
const translatedTrips = new Set(["10", "16"]);
export function hasTripPage(number, language) {
  return language === "ru" ? Object.hasOwn(orders, number) : translatedTrips.has(number);
}
const turns = { 10: "1452", 16: "1402" };

const copy = {
  ar: {
    heading: "كيف تصل إلى وجهتك؟", bus: "الحافلة رقم ", city: "باتومي", map: "افتح المسار على الخريطة", list: "جميع المحطات", highlights: "المحطات الرئيسية", back: "حافلات باتومي",
    trips: ["من المطار إلى وسط المدينة", "من وسط المدينة إلى الحديقة النباتية", "من باتومي إلى ساربي"],
    rides: [
      "استقل الحافلة رقم 10 من المطار باتجاه الحديقة النباتية. انزل عند المسرح الدرامي للوصول إلى وسط المدينة.",
      "استقل الحافلة رقم 10 من المسرح الدرامي باتجاه الحديقة النباتية وانزل عند شارع باغي. في طريق العودة، اركب من محطة «الحديقة النباتية».",
      "استقل الحافلة رقم 16 باتجاه ساربي من محطة حافلات باتومي أو من ساحة تبليسي. انزل عند محطة ساربي.",
    ],
    directions: ["باتجاه الحديقة النباتية", "باتجاه المطار", "إلى ساربي", "إلى باتومي"],
  },
  uk: {
    heading: "Як дістатися", bus: "Автобус №", city: "Батумі", map: "Відкрити маршрут на карті", list: "Усі зупинки", highlights: "Основні зупинки", back: "Автобуси Батумі",
    trips: ["З аеропорту до центру", "З центру до Ботанічного саду", "З Батумі до Сарпі"],
    rides: [
      "В аеропорту сідайте на автобус №10 у напрямку Ботанічного саду. Щоб потрапити до центру, виходьте біля Драматичного театру.",
      "Біля Драматичного театру сідайте на автобус №10 у напрямку саду й виходьте на вулиці Багі. Назад сідайте на зупинці «Ботанічний сад».",
      "Сідайте на автобус №16 у напрямку Сарпі на автовокзалі Батумі або на Тбіліській площі. Виходьте на зупинці «Сарпі».",
    ],
    directions: ["До Ботанічного саду", "До аеропорту", "До Сарпі", "До Батумі"],
  },
  ru: {
    heading: "Как добраться", bus: "Автобус №", city: "Батуми", map: "Открыть маршрут на карте", list: "Все остановки", highlights: "Основные остановки", back: "Автобусы Батуми",
    trips: ["Из аэропорта в центр", "Из центра до Ботанического сада", "Из Батуми в Сарпи"],
    rides: ["От аэропорта садитесь в № 10 в сторону Ботанического сада. В центре можно выйти у Драматического театра.", "У Драматического театра садитесь в № 10 в сторону сада. Выходите на улице Баги. Обратно в город автобус отправляется от остановки «Ботанический сад».", "На автовокзале Батуми садитесь в № 16 в сторону Сарпи. Можно также сесть на Тбилисской площади. Выходите на остановке «Сарпи»."],
    directions: ["К Ботаническому саду", "К аэропорту", "В Сарпи", "В Батуми"],
  },
  th: {
    heading: "วิธีเดินทาง", bus: "รถประจำทาง ", city: "บาตูมี", map: "เปิดเส้นทางบนแผนที่", list: "ป้ายทั้งหมด", highlights: "ป้ายหลัก", back: "รถโดยสารบาตูมี",
    trips: ["สนามบินสู่ใจกลางเมือง", "ใจกลางเมืองไปยังสวนพฤกษศาสตร์", "บาตูมีถึงซาร์ปี"],
    rides: ["ที่สนามบิน ให้นั่งรถบัสสาย 10 ไปทางสวนพฤกษศาสตร์ ลงที่โรงละครเพื่อเข้าสู่ใจกลางเมือง", "ที่โรงละคร ให้นั่งรถบัสสาย 10 ไปทางสวน ลงที่ถนนบากี สำหรับการเดินทางขากลับ ให้ขึ้นรถที่ป้ายสวนพฤกษศาสตร์", "ขึ้นรถบัสสาย 16 ไปทาง Sarpi ที่สถานีขนส่ง บาตูมี หรือขึ้นที่จัตุรัส Tbilisi ลงที่ซาร์ปี"],
    directions: ["ไปทางสวนพฤกษศาสตร์", "มุ่งหน้าสู่สนามบิน", "ถึงซาร์ปี้", "ถึงบาตูมี"],
  },
  en: {
    heading: "How to get there", bus: "Bus ", city: "Batumi", map: "Open route on the map", list: "All stops", highlights: "Key stops", back: "Batumi buses",
    trips: ["Airport to the city centre", "City centre to the Botanical Garden", "Batumi to Sarpi"],
    rides: ["At the airport, take bus 10 towards the Botanical Garden. Get off at the Drama Theatre for the city centre.", "At the Drama Theatre, take bus 10 towards the garden. Get off on Bagi Street. For the return ride, board at the Botanical Garden stop.", "Take bus 16 towards Sarpi at Batumi Bus Station or board at Tbilisi Square. Get off at Sarpi."],
    directions: ["Towards the Botanical Garden", "Towards the airport", "To Sarpi", "To Batumi"],
  },
  ka: {
    heading: "როგორ მივიდეთ", bus: "ავტობუსი №", city: "ბათუმი", map: "მარშრუტის ნახვა რუკაზე", list: "ყველა გაჩერება", highlights: "ძირითადი გაჩერებები", back: "ბათუმის ავტობუსები",
    trips: ["აეროპორტიდან ქალაქის ცენტრში", "ცენტრიდან ბოტანიკურ ბაღამდე", "ბათუმიდან სარფში"],
    rides: ["აეროპორტში ჩაჯექით №10 ავტობუსში ბოტანიკური ბაღის მიმართულებით. ქალაქის ცენტრში ჩამოდით დრამატულ თეატრთან.", "დრამატულ თეატრთან ჩაჯექით №10 ავტობუსში ბოტანიკური ბაღის მიმართულებით. ჩამოდით ბაღის ქუჩაზე. უკან დასაბრუნებლად ჩაჯექით გაჩერებაზე „ბოტანიკური ბაღი“.", "ბათუმის ავტოსადგურში ჩაჯექით №16 ავტობუსში სარფის მიმართულებით. ასვლა თბილისის მოედანზეც შეგიძლიათ. ჩამოდით სარფში."],
    directions: ["ბოტანიკური ბაღისკენ", "აეროპორტისკენ", "სარფისკენ", "ბათუმისკენ"],
  },
  de: {
    heading: "So kommen Sie ans Ziel", bus: "Bus ", city: "Batumi", map: "Linie auf der Karte öffnen", list: "Alle Haltestellen", highlights: "Wichtige Haltestellen", back: "Busse in Batumi",
    trips: ["Vom Flughafen ins Zentrum", "Vom Zentrum zum Botanischen Garten", "Von Batumi nach Sarpi"],
    rides: ["Nehmen Sie am Flughafen die Linie 10 Richtung Botanischer Garten. Für das Zentrum steigen Sie am Schauspielhaus aus.", "Nehmen Sie am Schauspielhaus die Linie 10 Richtung Botanischer Garten und steigen Sie an der Bagi-Straße aus. Die Rückfahrt beginnt an der Haltestelle Botanischer Garten.", "Nehmen Sie am Busbahnhof Batumi die Linie 16 Richtung Sarpi. Sie können auch am Tbilisi-Platz einsteigen. Steigen Sie in Sarpi aus."],
    directions: ["Richtung Botanischer Garten", "Richtung Flughafen", "Nach Sarpi", "Nach Batumi"],
  },
  fr: {
    heading: "Comment s’y rendre", bus: "Bus nº ", city: "Batoumi", map: "Voir la ligne sur la carte", list: "Tous les arrêts", highlights: "Principaux arrêts", back: "Bus de Batoumi",
    trips: ["De l’aéroport au centre-ville", "Du centre au jardin botanique", "De Batoumi à Sarpi"],
    rides: ["À l’aéroport, prenez le bus 10 vers le jardin botanique. Pour le centre-ville, descendez au théâtre dramatique.", "Au théâtre dramatique, prenez le bus 10 vers le jardin botanique et descendez rue Bagi. Pour le retour, montez à l’arrêt Jardin botanique.", "Prenez le bus 16 vers Sarpi à la gare routière de Batoumi ou sur la place de Tbilissi. Descendez à Sarpi."],
    directions: ["Vers le jardin botanique", "Vers l’aéroport", "Vers Sarpi", "Vers Batoumi"],
  },
  "zh-Hans": {
    heading: "交通指南", bus: "公交线路 ", city: "巴统", map: "在地图上查看线路", list: "全部站点", highlights: "主要站点", back: "巴统公交",
    trips: ["从机场到市中心", "从市中心到植物园", "从巴统到萨尔皮"],
    rides: ["在机场乘坐开往植物园方向的10路公交车，到市中心可在剧院站下车。", "在剧院站乘坐开往植物园方向的10路公交车，在巴吉街下车。返程请在植物园站上车。", "在巴统汽车站乘坐开往萨尔皮的16路公交车，也可在第比利斯广场上车，在萨尔皮站下车。"],
    directions: ["往植物园", "往机场", "往萨尔皮", "往巴统"],
  },
};

const trips = [
  { number: "10", stops: ["1452", "1002"] },
  { number: "10", stops: ["1002", "1801"] },
  { number: "16", stops: ["1463", "1402"] },
];
const keyStops = {
  10: [["1452", "1008", "1002", "1080", "1408", "1801"], ["1798", "1407", "1283", "1085", "1001", "1452"]],
  16: [["1463", "1219", "1095", "1105", "1950", "1402"], ["1402", "1359", "1102", "1092", "1222", "1232"]],
};
const routeTenCopy = {
  ar: {
    title: "حافلة باتومي رقم 10 بين المطار والحديقة النباتية",
    description: "مسار الحافلة رقم 10 في باتومي من المطار عبر وسط المدينة إلى الحديقة النباتية. جميع المحطات في الاتجاهين ورابط للخريطة المباشرة.",
    intro: "تربط الحافلة رقم 10 بين مطار باتومي ووسط المدينة ومحطة القطار والحديقة النباتية.",
    map: "افتح الحافلة رقم 10 على الخريطة المباشرة",
    arrival: "لمعرفة موعد وصول الحافلة رقم 10، افتح الخريطة واضغط على محطتك.",
    navLabel: "اتجاهات المسار",
    navLinks: ["من المطار", "إلى المطار"],
    directions: [
      ["من المطار عبر وسط المدينة إلى الحديقة النباتية", "اركب من محطة «المطار» (1452). انزل عند المسرح الدرامي (1002) للوصول إلى وسط المدينة، أو عند شارع باغي (1801) للوصول إلى الحديقة النباتية."],
      ["من الحديقة النباتية عبر وسط المدينة إلى المطار", "اركب من محطة «الحديقة النباتية» (1798) أو من المسرح الدرامي (1001) في وسط المدينة. المحطة الأخيرة هي «المطار» (1452)."],
    ],
  },
  de: {
    title: "Bus 10 in Batumi — Flughafen bis Botanischer Garten",
    description: "Buslinie 10 in Batumi vom Flughafen über das Stadtzentrum zum Botanischen Garten. Alle Haltestellen in beiden Richtungen und die Live-Karte.",
    intro: "Bus 10 verbindet den Flughafen Batumi mit dem Stadtzentrum, dem Bahnhof und dem Botanischen Garten.",
    map: "Bus 10 auf der Live-Karte öffnen",
    arrival: "Tippe auf deine Haltestelle auf der Live-Karte, um die nächste Ankunft von Bus 10 zu prüfen.",
    navLabel: "Fahrtrichtungen",
    navLinks: ["Ab Flughafen", "Zum Flughafen"],
    directions: [
      ["Vom Flughafen über das Zentrum zum Botanischen Garten", "Steig an der Haltestelle „Flughafen“ (1452) ein. Für das Zentrum steigst du am Schauspielhaus (1002) aus, für den Botanischen Garten an der Bagi-Straße (1801)."],
      ["Vom Botanischen Garten über das Zentrum zum Flughafen", "Steig am Botanischen Garten (1798) oder im Zentrum am Schauspielhaus (1001) ein. Die Endhaltestelle ist „Flughafen“ (1452)."],
    ],
  },
  fr: {
    title: "Bus 10 à Batoumi — de l’aéroport au jardin botanique",
    description: "Le bus 10 à Batoumi relie l’aéroport, le centre-ville et le jardin botanique. Consultez les arrêts dans les deux sens et suivez le bus sur la carte.",
    intro: "Le bus 10 dessert l’aéroport de Batoumi, le centre-ville, la gare ferroviaire et le jardin botanique.",
    map: "Voir le bus 10 sur la carte en direct",
    arrival: "Pour connaître le prochain passage du bus 10, ouvrez la carte et touchez votre arrêt.",
    navLabel: "Sens de circulation",
    navLinks: ["Depuis l’aéroport", "Vers l’aéroport"],
    directions: [
      ["De l’aéroport au jardin botanique par le centre-ville", "Montez à l’arrêt « Aéroport » (1452). Descendez au théâtre dramatique (1002) pour le centre-ville ou rue Bagi (1801) pour le jardin botanique."],
      ["Du jardin botanique à l’aéroport par le centre-ville", "Montez à l’arrêt « Jardin botanique » (1798) ou au théâtre dramatique (1001) dans le centre. Le terminus est l’arrêt « Aéroport » (1452)."],
    ],
  },
  ru: {
    title: "Автобус №10 в Батуми — маршрут Аэропорт — Ботанический сад",
    description: "Маршрут автобуса №10 в Батуми от аэропорта через центр до Ботанического сада. Остановки в обе стороны и ссылка на живую карту с ближайшими прибытиями.",
    intro: "Автобус №10 связывает аэропорт Батуми, центр города, железнодорожный вокзал и Ботанический сад.",
    map: "Открыть автобус №10 на живой карте",
    arrival: "Чтобы узнать, когда подойдёт №10, откройте маршрут на карте и нажмите на свою остановку.",
    navLabel: "Направления маршрута",
    navLinks: ["Из аэропорта", "В аэропорт"],
    directions: [
      ["Из аэропорта через центр к Ботаническому саду", "Садитесь на остановке «Аэропорт» (1452). Для центра выходите у Драматического театра (1002), для Ботанического сада — на ул. Баги (1801)."],
      ["От Ботанического сада через центр к аэропорту", "У сада садитесь на остановке «Ботанический сад» (1798), в центре — на остановке «Драматический театр» (1001). Конечная — «Аэропорт» (1452)."],
    ],
  },
  uk: {
    title: "Автобус №10 у Батумі — з аеропорту до Ботанічного саду",
    description: "Маршрут автобуса №10 у Батумі з аеропорту через центр до Ботанічного саду. Перегляньте зупинки в обох напрямках і рух автобуса на карті.",
    intro: "Автобус №10 сполучає аеропорт Батумі, центр міста, залізничний вокзал і Ботанічний сад.",
    map: "Відкрити автобус №10 на онлайн-карті",
    arrival: "Щоб дізнатися, коли приїде автобус №10, відкрийте карту й торкніться своєї зупинки.",
    navLabel: "Напрямки маршруту",
    navLinks: ["З аеропорту", "До аеропорту"],
    directions: [
      ["З аеропорту через центр до Ботанічного саду", "Сідайте на зупинці «Аеропорт» (1452). Для центру виходьте біля Драматичного театру (1002), для Ботанічного саду — на вул. Багі (1801)."],
      ["Від Ботанічного саду через центр до аеропорту", "Біля саду сідайте на зупинці «Ботанічний сад» (1798), у центрі — на зупинці «Драматичний театр» (1001). Кінцева зупинка — «Аеропорт» (1452)."],
    ],
  },
};

export function routesServing(...codes) {
  return tripNumbers.filter(number => codes.some(code => orders[number].includes(code)));
}
export function tripPath(number, language) {
  return cityPagePath(`batumi-bus-${number.toLowerCase()}`, language);
}
function stopLabel(code, lang, esc) {
  const stop = byCode.get(code);
  return `${esc(stop.name[lang])} <small${lang === "ar" ? ' dir="ltr"' : ''}>· ${stop.code}</small>`;
}
export function renderTrips(language, esc) {
  const c = copy[language];
  const lang = language === "zh-Hans" ? "zh" : language;
  const arrow = language === "ar" ? " ← " : " → ";
  return `<section class="wrap batumi-trips" aria-labelledby="how-to-get">
      <h2 id="how-to-get">${c.heading}</h2>
      <div class="trip-grid">${trips.map(({ number, stops }, i) => `<article>
        <h3><a href="${tripPath(number, language)}#${i === 2 ? "sarpi" : "garden"}">${c.trips[i]}</a></h3>
        <p>${c.rides[i]}</p><p class="trip-stops">${c.bus}${number} · ${stops.map(code => stopLabel(code, lang, esc)).join(arrow)}</p>
      </article>`).join("\n")}</div>
    </section>`;
}
export function routePage(number, language, esc) {
  const c = copy[language];
  const lang = language === "zh-Hans" ? "zh" : language;
  const route = batumiRoutes.find(r => r.number === number);
  const name = code => byCode.get(code).name.ru;
  const pathFor = other => tripPath(other, language);
  const russian = language === "ru"
    ? russianRoutePage(number, route, orders, { name, label: code => stopLabel(code, lang, esc), pathFor, esc }) : undefined;
  if (!translatedTrips.has(number)) return russian;
  const detail = number === "10" ? routeTenCopy[language] : undefined;
  const title = detail?.title ?? russian?.heading ?? `${c.city} · ${c.bus}${number} · ${route.name[lang]}`;
  const outbound = number === "10" ? 0 : 2;
  const sequence = orders[number];
  const turn = sequence.indexOf(turns[number]);
  const first = sequence.slice(0, turn + 1);
  const second = sequence.slice(turn);
  const legs = number === "10" ? [second, first] : [first, second];
  const anchors = number === "10" ? ["garden", "airport"] : ["sarpi", "batumi"];
  const intro = detail?.intro ?? c.rides[outbound];
  const description = detail?.description ?? russian?.description ?? c.rides[outbound];
  const backAnchor = detail ? "batumi-routes" : "how-to-get";
  const arrivalHelp = detail ? `
      <p>${esc(detail.arrival)}</p>
      <nav class="guide-jumps" aria-label="${esc(detail.navLabel)}">
        <a href="#garden">${esc(detail.navLinks[0])}</a>
        <a href="#airport">${esc(detail.navLinks[1])}</a>
      </nav>` : "";
  const backArrow = language === "ar" ? "→" : "←";
  const main = `<div class="wrap route-detail">
      <a href="${cityPagePath("batumi", language)}#${backAnchor}">${backArrow} ${c.back}</a>
      <h1>${esc(title)}</h1>
      <p>${esc(intro)}</p>${russian ? `
      ${routeFacts(number, sequence, esc)}` : ""}
      <a class="button city-guide__cta" href="https://app.geotransit.com.ge/?city=batumi&amp;route=${encodeURIComponent(route.id)}" data-analytics-platform="web">${esc(detail?.map ?? c.map)}</a>${arrivalHelp}
      <div class="trip-directions">${legs.map((codes, i) => `<section id="${anchors[i]}">
        <h2>${esc(detail?.directions[i][0] ?? c.directions[outbound + i])}</h2>${detail ? `<p>${esc(detail.directions[i][1])}</p>` : ""}<p>${c.highlights}</p>
        <ol>${keyStops[number][i].map(code => `<li>${stopLabel(code, lang, esc)}</li>`).join("")}</ol>
        <details><summary>${c.list} (${codes.length})</summary>
          <ol>${codes.map(code => `<li>${stopLabel(code, lang, esc)}</li>`).join("")}</ol>
        </details></section>`).join("\n")}</div>${russian ? `
      ${routeTransfers(number, orders, name, pathFor, esc)}` : ""}
    </div>`;
  return { heading: title, title: `${title} | Georgia Transit`, description, main };
}
