import { routesServing, tripPath } from "./batumi-trips.mjs";
import { minibusNumbers } from "./batumi-route-pages.mjs";

const link = number => `<a href="${tripPath(number, "ru")}">№${number}</a>`;
const serving = (...codes) => routesServing(...codes).map(link).join(", ");

// Fare and payment sources were checked on 2026-12-22.
export function batumiQuestions(esc) {
  const rows = [
    ["Какой автобус идёт в аэропорт Батуми?",
      `У терминала останавливаются ${serving("1452")}. По пути от автовокзала в Сарпи у аэропорта останавливается и ${serving("1950")}.`],
    ["Как часто ходят автобусы в Батуми?",
      `Зависит от маршрута. По постановлению мэрии ${link("1")} и ${link("1A")} ходят в среднем раз в 10 минут, ${link("11")} — раз в 12, ${link("16")} — раз в 21, ${link("10")} — раз в 34. Когда подойдёт ближайший, видно на <a href="https://app.geotransit.com.ge/?city=batumi" data-analytics-platform="web">живой карте</a>.`],
    ["Можно ли заплатить банковской картой или наличными?",
      `Банковской картой можно, наличными в городских автобусах не платят. Тариф 0,70 ₾ утверждён для транспортной карты, с банковской <a href="https://madloba.info/faq/city-transport-and-parking/batumi-public-transport-fares/">могут списать около 1 ₾</a>.`],
    ["Какие автобусы идут на автовокзал?",
      `Остановок две. «Автовокзал Батуми» (1463): ${serving("1463")}. «Автовокзал» (1222): ${serving("1222")}.`],
    ["Как доехать до железнодорожного вокзала?", `Подойдут ${serving("1407", "1408")}.`],
    ["Чем микроавтобусы отличаются от маршруток?",
      `Маршруты ${minibusNumbers.map(link).join(", ")} обслуживают муниципальные микроавтобусы, проезд <a href="https://batumicc.ge/ka/news/384">тоже стоит 0,70 ₾</a>. Маршрутки частных перевозчиков ходят по своим линиям, в них обычно платят наличными. На нашей карте их нет.`],
  ];
  return `<section class="wrap city-questions" aria-labelledby="questions">
      <h2 id="questions">Частые вопросы об автобусах Батуми</h2>
      ${rows.map(([question, answer]) => `<article><h3>${esc(question)}</h3><p>${answer}</p></article>`).join("\n      ")}
    </section>`;
}
