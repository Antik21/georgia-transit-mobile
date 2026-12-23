// Russian route pages for every Batumi line. Routes 10 and 16 add these facts to their own pages.
const M3 = "https://matsne.gov.ge/ka/document/view/6300573";
const M2 = "https://matsne.gov.ge/ka/document/view/6766939";

// Average minutes from the municipal annexes, checked on 2026-12-22. Lines 6, 9 and 13 now run
// differently from the 2024 annex and 37 is absent from both, so they have no interval here.
const busIntervals = {
  "1": 10, "1A": 10, "2": 26, "2A": 26, "3": 14, "4": 14, "7": 15, "7A": 15, "8": 14, "10": 34, "10A": 34,
  "11": 12, "12": 14, "14": 13, "15": 27, "16": 21, "19": 15,
};
const minibusIntervals = { "20": 12, "21": 40, "22": 60, "26": 60, "27": 16, "33": 120, "35": 120 };
export const minibusNumbers = Object.keys(minibusIntervals);

export function interval(number) {
  if (Object.hasOwn(busIntervals, number)) return { minutes: busIntervals[number], source: M3, year: 2024 };
  if (Object.hasOwn(minibusIntervals, number)) return { minutes: minibusIntervals[number], source: M2, year: 2026 };
  return undefined;
}

export function intervalLabel(minutes) {
  return minutes % 60 === 0 ? (minutes === 60 ? "раз в час" : `раз в ${minutes / 60} часа`) : `около ${minutes} мин`;
}

// The turning stop shared by both legs. Lines without an entry are loops.
export const turningStops = {
  "2": "1973", "2A": "1437", "3": "1028", "4": "597", "6": "1702", "8": "1804", "9": "1521", "10": "1452",
  "10A": "1457", "11": "1412", "12": "340", "13": "1087", "14": "1031", "15": "1299", "16": "1402", "19": "1583",
  "20": "1603", "21": "1596", "22": "1594", "26": "1554", "27": "1702", "33": "1603", "35": "1463", "37": "1899",
};
// The published stop order of 2A starts at the far end of its name.
const startsAtLastTerminal = new Set(["2A"]);

const notes = {
  "1": "№1A едет по тому же кольцу в обратную сторону.",
  "1A": "№1 едет по тому же кольцу в обратную сторону.",
  "2": "№2A идёт туда же, но заезжает на Новый бульвар.",
  "2A": "№2 идёт туда же, но без заезда на Новый бульвар.",
  "6": "До Чакви и Букнари идёт также №27.",
  "7": "№7A едет по тому же кольцу в обратную сторону.",
  "7A": "№7 едет по тому же кольцу в обратную сторону.",
  "10A": "До Махинджаури маршрут совпадает с №10. Дальше №10 идёт к Ботаническому саду, а №10A — в Сахалвашо.",
  "20": "В Квариати идёт также №33, но заметно реже. До Сарпи едет №16.",
  "22": "По проспекту Фридона Халваши идут также №12 и №26.",
  "26": "По проспекту Фридона Халваши идут также №12 и №22.",
  "27": "До Чакви и Букнари идёт также №6.",
  "33": "В Квариати чаще ходит №20. До Сарпи едет №16.",
};

// Same-named stops here are within 120 m of each other, so a transfer is a short walk.
const hubs = [
  "Аэропорт", "Железнодорожный вокзал", "Автовокзал Батуми", "Автовокзал", "Тбилисская площадь", "Канатная дорога",
  "Драматический театр", "Махинджаури", "Республиканская больница",
];
const landmarks = [
  ...hubs, "Стадион «Динамо»", "Морской порт", "Дельфинарий", "Государственный университет им. Шота Руставели", "Дом юстиции",
  "Мэрия Батуми", "Цирк", "Рыбный рынок", "Археологический музей", "Политехнический университет", "Ледовая арена Батуми",
  "Дворец спорта Батуми", "Регби-арена", "Реферальная больница", "Больница матери и ребёнка им. М. Иашвили",
  "Музей религии", "Чакви (Ботаническая улица)", "Самеба", "Зона таможенного оформления (ГЭЗ)", "Католическая церковь",
];

function pickStops(codes, name) {
  const last = codes.length - 1;
  const ranked = codes.map((code, index) => ({ code, index, rank: landmarks.indexOf(name(code)) }))
    .filter(({ code, index, rank }) => index > 0 && index < last && rank >= 0
      && name(code) !== name(codes[0]) && name(code) !== name(codes[last])
      && codes.findIndex(other => name(other) === name(code)) === index)
    .sort((a, b) => a.rank - b.rank).slice(0, 6).sort((a, b) => a.index - b.index);
  return [codes[0], ...ranked.map(stop => stop.code), codes[last]];
}

function legs(number, route, codes) {
  if (!Object.hasOwn(turningStops, number)) return [{ title: "Остановки по кольцу", codes }];
  const turn = codes.indexOf(turningStops[number]);
  if (turn < 1) throw new Error(`Batumi route ${number} does not reach its turning stop`);
  const ends = route.name.ru.replace(/ \([^)]*\)$/, "").split(" — ");
  const [from, to] = startsAtLastTerminal.has(number) ? ends.toReversed() : ends;
  return [
    { title: `${from} → ${to}`, codes: codes.slice(0, turn + 1) },
    { title: `${to} → ${from}`, codes: codes.slice(turn) },
  ];
}

export function routeHeading(number, route) {
  const [, via] = route.name.ru.match(/^Кольцо .*\((.+)\)$/) ?? [];
  return via ? `Автобус №${number} в Батуми — кольцевой маршрут ${via}` : `Автобус №${number} в Батуми — маршрут ${route.name.ru}`;
}

export function routeFacts(number, codes, esc) {
  const headway = interval(number);
  const type = minibusNumbers.includes(number) ? "муниципальный микроавтобус" : undefined;
  const rows = [
    headway && ["Интервал", `${intervalLabel(headway.minutes)}, <a href="${headway.source}">в среднем по постановлению ${headway.year} года</a>`],
    ["Проезд", `0,70 ₾ по транспортной карте. <a href="/batumi-ru.html#batumi-fare">Как оплатить</a>`],
    ["Остановок", String(codes.length)],
    type && ["Транспорт", esc(type)],
  ].filter(Boolean);
  return `<dl class="route-facts">${rows.map(([term, value]) => `<div><dt>${term}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

export function routeTransfers(number, orders, name, pathFor, esc) {
  const served = other => new Set(orders[other].map(name));
  const own = served(number);
  const rows = hubs.filter(hub => own.has(hub)).map(hub => {
    const others = Object.keys(orders).filter(other => other !== number && served(other).has(hub)).sort(byNumber);
    return others.length ? `<li><b>${esc(hub)}</b> ${others.map(other => `<a href="${pathFor(other)}">№${other}</a>`).join(", ")}</li>` : "";
  }).filter(Boolean).slice(0, 5);
  return rows.length ? `<section class="route-transfers" aria-labelledby="transfers">
        <h2 id="transfers">Где пересесть</h2>
        <ul>${rows.join("\n")}</ul>
      </section>` : "";
}

export function byNumber(a, b) {
  return parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b);
}

export function russianRoutePage(number, route, orders, { name, label, pathFor, esc }) {
  const codes = orders[number];
  const heading = routeHeading(number, route);
  const headway = interval(number);
  const loop = !Object.hasOwn(turningStops, number);
  const passed = pickStops(codes, name).slice(1, -1).map(name).filter((stop, i, all) => all.indexOf(stop) === i);
  const intro = loop
    ? `Автобус №${number} ходит по кольцу ${route.name.ru.replace(/^Кольцо /, "")}.`
    : `Автобус №${number} ходит по маршруту ${route.name.ru}.`;
  const via = passed.length ? ` По пути: ${passed.join(", ")}.` : "";
  const every = headway ? ` Интервал ${intervalLabel(headway.minutes)}.` : "";
  const description = `Маршрут автобуса №${number} в Батуми: ${loop ? route.name.ru : route.name.ru.replace(" — ", " – ")}.${every} `
    + `Все остановки, пересадки, проезд 0,70 ₾ и живая карта.`;
  const main = `<div class="wrap route-detail">
      <a href="/batumi-ru.html#batumi-routes">← Автобусы Батуми</a>
      <h1>${esc(heading)}</h1>
      <p>${esc(intro + via)}${notes[number] ? ` ${esc(notes[number])}` : ""}</p>
      ${routeFacts(number, codes, esc)}
      <a class="button city-guide__cta" href="https://app.geotransit.com.ge/?city=batumi&amp;route=${encodeURIComponent(route.id)}" data-analytics-platform="web">Открыть автобус №${number} на живой карте</a>
      <p>Чтобы узнать, когда подойдёт №${number}, откройте маршрут на карте и нажмите на свою остановку.</p>
      <div class="trip-directions">${legs(number, route, codes).map((leg, i) => `<section id="direction-${i + 1}">
        <h2>${esc(leg.title)}</h2><p>Основные остановки</p>
        <ol>${pickStops(leg.codes, name).map(code => `<li>${label(code)}</li>`).join("")}</ol>
        <details><summary>Все остановки (${leg.codes.length})</summary>
          <ol>${leg.codes.map(code => `<li>${label(code)}</li>`).join("")}</ol>
        </details></section>`).join("\n")}</div>
      ${routeTransfers(number, orders, name, pathFor, esc)}
    </div>`;
  return { heading, title: `${heading} | Georgia Transit`, description, main };
}
