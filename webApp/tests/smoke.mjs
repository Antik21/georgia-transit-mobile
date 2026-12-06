import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  analyticsRequests, browserFixture, fallbackMapColor, fixtureAttribution, fixtureCityId, fixtureControl, fixtureHeadsign,
  fixtureRouteColor, fixtureRouteId, fixtureShapePath, fixtureStopId, fixtureTileColor, otherCityId,
  otherRouteId, otherShapePath, fixtureVehiclesPath, vehicleHeadlightColor, userLocationDotColor, stopPinGlyphColor,
  fixtureCityCreditUrl, hiddenCreditCityIds, plannerRouteColors, selectedPlannerRouteId,
} from './browser-fixtures.mjs';
import { plannerSmoke } from './planner-smoke.mjs';

const dist = resolve(process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url)));
const width = 390;
const height = 844;
const bffRequests = [];
const workerResponses = [];
const errors = [];
const runtimeHold = Promise.withResolvers();
fixtureControl.runtimeHold = runtimeHold.promise;

await access(join(dist, 'index.html'));
const profile = await mkdtemp(join(tmpdir(), 'georgia-transit-browser-smoke-'));
const { server, origin, fixture } = await startFixtureServer();
const chrome = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : 'google-chrome');
const devTools = startChrome(chrome, profile);

try {
  const { targetId } = await devTools.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await devTools.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => devTools.send(method, params, sessionId);

  devTools.onEvent(({ method, params }) => {
    if (method === 'Runtime.exceptionThrown') {
      errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    }
    if (method === 'Fetch.requestPaused') {
      const intercept = new URL(params.request.url).origin === origin
        ? send('Fetch.continueRequest', { requestId: params.requestId })
        : fulfill(send, params, fixture);
      // The page may cancel a paused request (e.g. a tile while the map moves) before it is answered.
      intercept.catch((error) => {
        if (!error.message.includes('Invalid InterceptionId')) errors.push(error.message);
      });
    }
  });

  await send('Runtime.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: 'https://*/*' }, { urlPattern: 'http://*/*' }] });
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  const navigation = await send('Page.navigate', { url: `${origin}/` });
  assert.equal(navigation.errorText, undefined, navigation.errorText);

  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };

  const visible = (selector) => `Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`;
  const testId = (id) => `[data-testid="${id}"]`;
  const cityOption = (id) => `${testId('city-option')}[data-city-id="${id}"]`;
  // The map panel opens only for a stop, the planner or a route; with nothing to show the map takes its place.
  const panelCollapsed = `!${visible(testId('map-panel'))} && !document.querySelector('${testId('stop-option')}')`
    + ` && Math.abs(document.querySelector('.map-region').getBoundingClientRect().width - window.innerWidth) < 1`;
  const fixtureRouteCss = `rgb(${fixtureRouteColor.join(', ')})`;
  const colorsOf = (selector) => `Array.from(document.querySelectorAll('${selector}'))
    .map((item) => [item.textContent, getComputedStyle(item).backgroundColor, getComputedStyle(item).color])`;
  const routeOption = (id) => `${testId('route-option')}[data-route-id="${id}"]`;
  const routePressed = (id, value) => `document.querySelector(${JSON.stringify(routeOption(id))})?.getAttribute('aria-pressed') === '${value}'`;
  const routesScreen = visible(testId('routes-screen'));
  const mapScreen = visible(testId('map-screen'));
  const cityScreen = visible(testId('city-screen'));
  const confirmCity = testId('confirm-city');
  const canConfirmCity = `document.querySelector('${confirmCity}')?.disabled === false`;
  const tileAttribution = `${visible('.maplibregl-ctrl-attrib')} && document.querySelector('.maplibregl-ctrl-attrib').textContent.includes(${JSON.stringify(fixtureAttribution)})`;
  const backVisible = 'window.__telegramSmoke?.backVisible === true';
  const arrivalsPanel = visible(testId('arrivals-panel'));
  const arrivalRow = `document.querySelector('${testId('arrival-row')}')`;
  const etaVisible = `${arrivalsPanel} && ${arrivalRow}?.textContent.includes(${JSON.stringify(fixtureHeadsign)}) && ${arrivalRow}?.querySelector('[data-kind="minutes"]')?.textContent.trim().startsWith('4 ')`;

  async function waitFor(label, condition) {
    const expiresAt = Date.now() + 15_000;
    let lastError;
    while (Date.now() < expiresAt) {
      try {
        if (await (typeof condition === 'function' ? condition() : evaluate(condition))) {
          console.log(`PASS ${label}`);
          return;
        }
      } catch (error) {
        lastError = error.message;
      }
      await delay(100);
    }
    const summary = await evaluate('document.body?.innerText?.slice(0, 400)').catch(() => 'unavailable');
    throw new Error(`${label} did not complete. Visible text: ${summary}${lastError ? ` (${lastError})` : ''}`);
  }

  // Runs `body` over the map canvas pixels of a fresh screenshot; it sees pixels, width, height and scale.
  async function analyzeMap(body) {
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    return evaluate(`(async () => {
      const bounds = document.querySelector('.maplibregl-canvas')?.getBoundingClientRect();
      if (!bounds?.width || !bounds.height) return false;
      const image = new Image();
      image.src = ${JSON.stringify(`data:image/png;base64,${data}`)};
      await image.decode();
      const scale = image.naturalWidth / window.innerWidth;
      const left = Math.max(0, Math.ceil(bounds.left * scale));
      const top = Math.max(0, Math.ceil(bounds.top * scale));
      const right = Math.min(image.naturalWidth, Math.floor(bounds.right * scale));
      const bottom = Math.min(image.naturalHeight, Math.floor(bounds.bottom * scale));
      const canvas = document.createElement('canvas');
      canvas.width = right - left;
      canvas.height = bottom - top;
      if (!canvas.width || !canvas.height) return false;
      const context = canvas.getContext('2d');
      context.drawImage(image, -left, -top);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const { width } = canvas;
      const toPage = (x, y) => ({ x: (x + left) / scale, y: (y + top) / scale });
      ${body}
    })()`);
  }

  function mapContainsColor(color, minimumPixels) {
    return analyzeMap(`
      const [red, green, blue] = ${JSON.stringify(color)};
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - red) <= 3 && Math.abs(pixels[i + 1] - green) <= 3 && Math.abs(pixels[i + 2] - blue) <= 3) {
          if (++count >= ${minimumPixels}) return true;
        }
      }
      return false;`);
  }

  // Pixels of a colour, as a count and their centroid in page coordinates.
  function colorCentroid(color) {
    return analyzeMap(`
      const [red, green, blue] = ${JSON.stringify(color)};
      let count = 0, sumX = 0, sumY = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - red) <= 3 && Math.abs(pixels[i + 1] - green) <= 3 && Math.abs(pixels[i + 2] - blue) <= 3) {
          count++;
          sumX += (i / 4) % width;
          sumY += Math.floor(i / 4 / width);
        }
      }
      return count ? { count, ...toPage(sumX / count, sumY / count) } : { count };`);
  }

  // The translucent pulse is the only thing that mixes the route colour into the plain fixture tiles.
  function pulseArea() {
    return analyzeMap(`
      const route = ${JSON.stringify(fixtureRouteColor)};
      const tile = ${JSON.stringify(fixtureTileColor)};
      const delta = route.map((value, index) => value - tile[index]);
      const length = Math.hypot(...delta);
      let count = 0, sumX = 0, sumY = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const offset = [0, 1, 2].map((index) => pixels[i + index] - tile[index]);
        const alpha = offset.reduce((sum, value, index) => sum + value * delta[index], 0) / length / length;
        if (alpha < 0.05 || alpha > 0.6) continue;
        if (Math.hypot(...offset.map((value, index) => value - alpha * delta[index])) > 4) continue;
        count++;
        sumX += (i / 4) % width;
        sumY += Math.floor(i / 4 / width);
      }
      return count ? { count, ...toPage(sumX / count, sumY / count) } : { count };`);
  }

  async function pulseAreas(samples) {
    const areas = [];
    for (let index = 0; index < samples; index++) {
      areas.push((await pulseArea()).count);
      await delay(150);
    }
    return areas;
  }

  async function cursorAt(point) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await delay(100);
    return evaluate(`document.querySelector('.maplibregl-canvas').style.cursor`);
  }

  async function tapAt(point) {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  async function stopPinPoint() {
    const glyph = await colorCentroid(stopPinGlyphColor);
    return glyph.count >= 20 ? glyph : null;
  }

  async function touchTarget(selector) {
    const point = await evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element || element.disabled) return null;
      element.scrollIntoView({ block: 'nearest' });
      const rect = element.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    assert.ok(point, `No enabled touch target: ${selector}`);
    return point;
  }

  const tap = async (selector) => tapAt(await touchTarget(selector));

  await waitFor('Startup shows the app logo and loading bar while the runtime loads', `(() => {
    const loading = document.querySelector('${testId('startup-loading')}');
    const logo = loading?.querySelector('.startup-logo');
    return Boolean(logo?.complete && logo.naturalWidth && logo.getBoundingClientRect().width >= 64
      && loading.querySelector('[role="status"]')?.textContent.trim()
      && loading.querySelector('.startup-progress')?.getBoundingClientRect().width >= 80
      && !loading.closest('main').querySelector('button') && !${cityScreen} && !${mapScreen});
  })()`);
  runtimeHold.resolve();
  await waitFor('Telegram host ready and expanded', 'window.__telegramSmoke?.ready === 1 && window.__telegramSmoke?.expand === 1');
  await waitFor('The Telegram opening records its analytics client', () => analyticsRequests.some(
    (event) => event.client === 'telegram_mini_app' && event.zoomType == null,
  ));
  await waitFor('First launch opens city selection', `${cityScreen} && !${mapScreen} && !${canConfirmCity}`);
  await waitFor('City options fit the mobile viewport', `${visible(cityOption(fixtureCityId))} && ${visible(cityOption(otherCityId))} && window.innerWidth === ${width} && document.documentElement.scrollWidth === ${width}`);
  const cityCredit = `.attribution-links a[href="${fixtureCityCreditUrl}"]`;
  await waitFor('City selection displays the credit for a city with public attribution', visible(`.city-options ${cityCredit}`));
  for (const id of hiddenCreditCityIds) {
    assert.equal(await evaluate(`document.querySelector('${cityOption(id)}').closest('li').querySelector('.attribution-links') === null`),
      true, `City selection must hide the credit for ${id}`);
  }
  await tap(cityOption(fixtureCityId));
  await waitFor('City selection enables confirmation', canConfirmCity);
  const incomingStops = Promise.withResolvers();
  fixtureControl.nearbyStopsHold = incomingStops.promise;
  try {
    await tap(confirmCity);
    await waitFor('Nearby stops load in the background without a map notification', async () =>
      bffRequests.includes(`/v1/cities/${fixtureCityId}/stops/nearby`)
      && await evaluate(`${mapScreen} && !${visible(testId('map-content-status'))}`));
  } finally {
    fixtureControl.nearbyStopsHold = null;
    incomingStops.resolve();
  }
  await waitFor('Selected city opens a full-width map without a nearby-stops list', `${mapScreen} && ${panelCollapsed}`);
  await waitFor('The map starts at the top of the viewport with the city switch over it', `(() => {
    const canvas = document.querySelector('.map-canvas').getBoundingClientRect();
    const citySwitch = document.querySelector('${testId('change-city')}');
    const city = citySwitch.getBoundingClientRect();
    return canvas.top === 0 && citySwitch.textContent.trim() === 'Demo City' && city.width > 0
      && city.top > canvas.top && city.bottom < canvas.bottom && city.right < canvas.right
      && city.left >= canvas.left + canvas.width / 2;
  })()`);
  const openPlanner = testId('open-planner');
  const openRoutes = testId('open-routes');
  const plannerLabel = `${openPlanner} .map-planner-label`;
  const compactPlanner = `(() => {
    const button = document.querySelector('${openPlanner}');
    const { width, height } = button.getBoundingClientRect();
    return width === 48 && height === 48 && getComputedStyle(button).borderRadius === '50%'
      && ${visible(`${openPlanner} .map-icon-journey`)} && !${visible(plannerLabel)}
      && button.getAttribute('aria-label') === button.querySelector('.map-planner-label').textContent;
  })()`;
  await waitFor('Map actions match the mobile layout', `(() => {
    const routes = document.querySelector('${openRoutes}').getBoundingClientRect();
    const map = document.querySelector('.map-region').getBoundingClientRect();
    const planner = document.querySelector('${openPlanner}').getBoundingClientRect();
    const zoomOut = document.querySelector('${testId('zoom-out')}').getBoundingClientRect();
    return routes.width > map.width * 0.8 && routes.top >= map.bottom
      && planner.width > 0 && planner.bottom <= zoomOut.bottom + 1 && planner.bottom >= zoomOut.top - 4
      && planner.right < zoomOut.left;
  })()`);
  await waitFor('The planner button shows its label before the first tap', visible(plannerLabel));
  await tap(openPlanner);
  await waitFor('A city without trip planning explains why the planner stays closed',
    `${visible(testId('planner-unavailable-notice'))} && !${visible(testId('planner-panel'))}`);
  await waitFor('The first tap makes the planner button a labelled icon-only circle', compactPlanner);
  await waitFor('MapLibre worker loads from the production build', () => workerResponses.includes(200));
  await waitFor('MapLibre renders pixels from the fixture vector tiles', () => mapContainsColor(fixtureTileColor, 2_000));
  await waitFor('Tile source attribution is visible', tileAttribution);
  await waitFor('The map displays the credit for a city with public attribution', visible(`.map-credits ${cityCredit}`));
  await waitFor('Nearby stops load as map pins only', async () => Boolean(await stopPinPoint()) && await evaluate(`${panelCollapsed} && !${visible(testId('map-content-status'))}`));
  function mapCenter() {
    return evaluate(`(() => {
      const rect = document.querySelector('.maplibregl-canvas').getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
  }
  const twistCenter = await mapCenter();
  // The fixture stop is at the camera centre; rotate off-centre so its pixels visibly move.
  twistCenter.x -= 70;
  const stopBeforeTwist = await stopPinPoint();
  async function twistMap(direction) {
    for (let degrees = 0; degrees <= 60; degrees += 10) {
      const radians = direction * degrees * Math.PI / 180;
      const touchPoints = [-1, 1].map((side, id) => ({
        id, x: twistCenter.x + side * 60 * Math.cos(radians), y: twistCenter.y + side * 60 * Math.sin(radians),
      }));
      await send('Input.dispatchTouchEvent', { type: degrees ? 'touchMove' : 'touchStart', touchPoints });
    }
    await delay(200);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await twistMap(1);
  await waitFor('A two-finger twist rotates the rendered stop around the map centre', async () => {
    const stop = await stopPinPoint();
    return stop && Math.hypot(stop.x - stopBeforeTwist.x, stop.y - stopBeforeTwist.y) > 10;
  });
  assert.equal(await evaluate("document.querySelector('.maplibregl-ctrl-compass')"), null, 'Rotation works without a compass');
  await twistMap(-1);
  await waitFor('The reverse twist restores the stop position', async () => {
    const stop = await stopPinPoint();
    return stop && Math.hypot(stop.x - stopBeforeTwist.x, stop.y - stopBeforeTwist.y) < 3;
  });
  await tapAt(await stopPinPoint());
  await waitFor('ETA panel shows BFF arrival', etaVisible);
  const stopOpenEvents = () => analyticsRequests.filter((event) => event.stopOpening);
  await waitFor('Opening a stop records its city', () => stopOpenEvents().length === 1);
  assert.equal(stopOpenEvents()[0].stopOpening.cityId, fixtureCityId);
  assert.deepEqual(Object.keys(stopOpenEvents()[0].stopOpening).sort(), ['cityId', 'eventId']);
  await waitFor('The selected stop uses the mobile green outline', () => mapContainsColor([39, 174, 122], 25));
  await waitFor('Arrival and stop route badges use the BFF route colour', `JSON.stringify(${colorsOf(testId('arrival-route'))}) === ${JSON.stringify(JSON.stringify([['D1', `rgb(${fixtureRouteColor.join(', ')})`, 'rgb(255, 255, 255)']]))}
    && JSON.stringify(${colorsOf(testId('stop-route-chip'))}) === ${JSON.stringify(JSON.stringify([['D1', `rgb(${fixtureRouteColor.join(', ')})`, 'rgb(255, 255, 255)']]))}`);
  await waitFor('Telegram BackButton handles the ETA panel', `${backVisible} && typeof window.__telegramSmoke.backHandler === 'function'`);
  await evaluate('window.__telegramSmoke.backHandler(); true');
  await waitFor(
    'Telegram back dismisses ETA',
    `!${arrivalsPanel} && ${panelCollapsed} && window.__telegramSmoke?.backVisible === false`,
  );
  await waitFor('The native stop pin draws on the MapLibre canvas', async () => Boolean(await stopPinPoint()));
  assert.equal(await evaluate(`document.querySelectorAll('.maplibregl-marker').length`), 0, 'Stops must not be DOM markers');
  await tapAt(await stopPinPoint());
  await waitFor('Tapping the canvas pin opens the same BFF arrival', etaVisible);
  await waitFor('Reopening a stop in the same session records another opening', () => stopOpenEvents().length === 2);
  assert.equal(stopOpenEvents()[1].sessionId, stopOpenEvents()[0].sessionId);
  assert.equal(stopOpenEvents()[1].stopOpening.cityId, fixtureCityId);
  assert.notEqual(stopOpenEvents()[1].stopOpening.eventId, stopOpenEvents()[0].stopOpening.eventId);
  await tap(testId('dismiss-arrivals'));
  await waitFor('In-app close collapses the panel back to the map', `!${arrivalsPanel} && ${panelCollapsed}`);
  await waitFor('The stop pin is available for the timetable', async () => Boolean(await stopPinPoint()));
  fixtureControl.scheduledArrivals = true;
  await tapAt(await stopPinPoint());
  await waitFor('The timetable shows one source above the stop name and clock times across midnight', `(() => {
    const panel = document.querySelector('${testId('arrivals-panel')}');
    const headerSource = panel?.querySelector('.arrivals-heading > .arrival-source');
    const time = panel?.querySelector('[data-kind="schedule"]');
    return headerSource?.nextElementSibling?.matches('h1') && panel.querySelectorAll('.arrival-source').length === 1
      && time?.textContent.trim().split(/\\s+/).join(' ') === '23:55 00:05';
  })()`);
  fixtureControl.scheduledArrivals = false;
  await tap(testId('dismiss-arrivals'));
  await waitFor('Closing the timetable returns to the map', `!${arrivalsPanel} && ${panelCollapsed}`);
  let pinPoint;
  await waitFor('The stop pin settles after the ETA camera move', async () => Boolean(pinPoint = await stopPinPoint()));
  const beforeSelection = await mapCenter();

  await tap(testId('open-routes'));
  await waitFor('Route picker loads both catalog entries', `${routesScreen} && ${visible(routeOption(fixtureRouteId))} && ${visible(routeOption(otherRouteId))}`);
  const routeSearchEvents = () => analyticsRequests.filter((event) => event.routeSearchUsed);
  await tap(testId('route-search'));
  await send('Input.insertText', { text: ' ' });
  await delay(200);
  assert.equal(routeSearchEvents().length, 0, 'Focusing search and entering whitespace do not record use');
  await send('Input.insertText', { text: 'D' });
  await waitFor('The first search character records usage', () => routeSearchEvents().length === 1);
  await send('Input.insertText', { text: '1' });
  await waitFor('Route search filters by route number', `${visible(routeOption(fixtureRouteId))} && !${visible(routeOption(otherRouteId))}`);
  await tap(routeOption(fixtureRouteId));
  await waitFor('Tapping a route updates the selection draft', routePressed(fixtureRouteId, true));
  const incomingShape = Promise.withResolvers();
  fixtureControl.routeShapeHold = incomingShape.promise;
  try {
    await tap(testId('confirm-routes'));
    await waitFor('Confirm returns to the map', `${mapScreen} && !${routesScreen}`);
    await waitFor('The chip only shows the route number while geometry loads', async () =>
      bffRequests.includes(fixtureShapePath) && await evaluate(`(() => {
        const focus = document.querySelector('${testId('focus-route')}');
        return Boolean(focus?.querySelector('.spinner') && focus.textContent.trim() === 'D1');
      })()`));
  } finally {
    fixtureControl.routeShapeHold = null;
    incomingShape.resolve();
  }
  const routeSelectionEvents = () => analyticsRequests.filter((event) => event.routesSelection);
  await waitFor('Confirm records the route city and selected count', () => routeSelectionEvents().some(
    ({ routesSelection }) => routesSelection.cityId === fixtureCityId && routesSelection.routeCount === 1,
  ));
  assert.equal(routeSearchEvents().length, 1, 'Further input is deduplicated within the session');
  assert.deepEqual(Object.keys(routeSearchEvents()[0]).sort(), [
    'client', 'deviceId', 'routeSearchUsed', 'sessionId', 'time',
  ], 'The search request carries no query text');
  await waitFor('The selected route geometry draws on the MapLibre canvas', () => mapContainsColor(fixtureRouteColor, 75));
  await waitFor('A stop on the selected route switches to the route-coloured pin', async () => !(await stopPinPoint()));
  await waitFor('The route chip uses the route palette and keeps separate map actions', `(() => {
    const chip = document.querySelector('${testId('route-legend')} .map-route-chip');
    return Boolean(chip && getComputedStyle(chip).backgroundColor === '${fixtureRouteCss}'
      && chip.querySelector('${testId('focus-route')} svg')
      && chip.querySelector('${testId('remove-route')} svg'));
  })()`);
  await tap(testId('focus-route'));
  await waitFor('Tapping the route chip highlights its line', `document.querySelector('${testId('focus-route')}')?.getAttribute('aria-pressed') === 'true'`);
  // The new route legend takes space below the canvas and shifts its centre.
  const afterSelection = await mapCenter();
  await tapAt({
    x: pinPoint.x + afterSelection.x - beforeSelection.x,
    y: pinPoint.y + afterSelection.y - beforeSelection.y,
  });
  await waitFor('Tapping the route-coloured pin opens ETA with a route selected', etaVisible);
  await waitFor('The stop panel marks the selected route chip', `document.querySelector('${testId('stop-route-chip')}')?.dataset.selected === 'true'`);
  await tap(testId('dismiss-arrivals'));
  await waitFor('ETA closes back to the map with the route selected', `!${arrivalsPanel} && ${panelCollapsed}`);
  await tap(testId('zoom-out'));
  // Wait for the 250 ms camera animation before sampling a tap position.
  await delay(400);
  let routeDot;
  await waitFor('Zooming out draws a white stop with a route-coloured rim', async () => {
    routeDot = await analyzeMap(`
      const rim = ${JSON.stringify(fixtureRouteColor)};
      const isColor = (x, y, color) => color.every((value, i) =>
        Math.abs(pixels[(y * width + x) * 4 + i] - value) <= 3);
      const offset = Math.round(5 * scale);
      for (let y = offset; y < canvas.height - offset; y++) {
        // The fixture stop projects onto the route at the centre longitude. Exclude the bus badge.
        for (let x = Math.floor(width / 2 - 10 * scale); x <= width / 2 + 10 * scale; x++) {
          if (isColor(x, y, [255, 255, 255]) && isColor(x - offset, y, rim) && isColor(x + offset, y, rim)
              && isColor(x, y - offset, rim) && isColor(x, y + offset, rim)) return toPage(x, y);
        }
      }
      return null;`);
    return Boolean(routeDot);
  });
  await tapAt(routeDot);
  await waitFor('Tapping the compact stop opens the same arrival', etaVisible);
  await tap(testId('dismiss-arrivals'));
  await tap(testId('zoom-in'));
  await waitFor('The live vehicle badge draws on the MapLibre canvas', () => mapContainsColor(vehicleHeadlightColor, 6));
  const vehicleSummary = `(document.querySelector('${testId('vehicle-summary')}')?.textContent ?? '')`;
  await waitFor('Screen readers get the live vehicle count per route', `${vehicleSummary}.includes('D1: 1, live')`);
  fixtureControl.staleVehicles = true;
  await waitFor('Older vehicle positions are announced without a visible status',
    `${vehicleSummary}.includes('showing older positions') && !document.querySelector('${testId('vehicle-status')}')`);
  fixtureControl.staleVehicles = false;
  await waitFor('Fresh positions update the accessibility summary', `${vehicleSummary}.includes('D1: 1, live')`);

  const animatedAreas = await pulseAreas(10);
  assert.ok(Math.min(...animatedAreas) > 0 && Math.max(...animatedAreas) > Math.min(...animatedAreas) * 1.5,
    `The vehicle pulse must grow and shrink, got areas ${animatedAreas}`);
  console.log('PASS The vehicle pulse animates under the badge');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await delay(300);
  const staticAreas = await pulseAreas(4);
  assert.ok(Math.min(...staticAreas) > 1_000 && Math.max(...staticAreas) - Math.min(...staticAreas) <= Math.max(...staticAreas) * 0.05,
    `Reduced motion must keep a static pulse ring, got areas ${staticAreas}`);
  console.log('PASS Reduced motion freezes the vehicle pulse');

  const vehicleCenter = await pulseArea();
  const nearBadge = { x: vehicleCenter.x, y: vehicleCenter.y + 30 };
  const awayFromBadge = { x: vehicleCenter.x, y: vehicleCenter.y + 60 };
  assert.equal(await cursorAt(nearBadge), 'pointer', 'A point beside the badge must fall inside the 48 px vehicle target');
  assert.equal(await cursorAt(awayFromBadge), '', 'A point well clear of the badge must not target the vehicle');
  console.log('PASS The vehicle target extends to 48×48 around the badge');
  const vehicleTapEvents = () => analyticsRequests.filter((event) => event.vehicleTapId);
  await tapAt(awayFromBadge);
  await delay(400);
  assert.equal(vehicleTapEvents().length, 0, 'Tapping empty map space must not record a vehicle tap');
  await tapAt(vehicleCenter);
  await waitFor('Tapping a bus badge records the interaction', () => vehicleTapEvents().length === 1);
  assert.deepEqual(Object.keys(vehicleTapEvents()[0]).sort(), ['client', 'deviceId', 'sessionId', 'time', 'vehicleTapId']);
  await delay(400);
  await tapAt(vehicleCenter);
  await waitFor('A second tap in the same session records a separate interaction', () => vehicleTapEvents().length === 2);
  assert.notEqual(vehicleTapEvents()[0].vehicleTapId, vehicleTapEvents()[1].vehicleTapId);
  await send('Emulation.setEmulatedMedia', { features: [] });

  const start = await colorCentroid(vehicleHeadlightColor);
  assert.ok(start.count > 0, 'The vehicle headlights must be visible before it moves');
  fixtureControl.vehicleAdvanced = true;
  const travelled = [];
  const travelExpiresAt = Date.now() + 25_000;
  while (Date.now() < travelExpiresAt) {
    const current = await colorCentroid(vehicleHeadlightColor);
    if (current.count) travelled.push(Math.hypot(current.x - start.x, current.y - start.y));
    const settled = travelled.length > 8 && travelled.slice(-8).every((distance) => Math.abs(distance - travelled.at(-1)) < 1);
    if (settled && travelled.at(-1) > 10) break;
    await delay(200);
  }
  const finalDistance = travelled.at(-1) ?? 0;
  assert.ok(finalDistance > 10, `The vehicle must reach its next polled position, travelled ${finalDistance}`);
  assert.ok(travelled.some((distance) => distance > finalDistance * 0.2 && distance < finalDistance * 0.8),
    `The vehicle must glide between polls instead of jumping, distances ${travelled.map(Math.round)}`);
  console.log('PASS The vehicle glides between polled positions');

  await tap(testId('open-routes'));
  const vehicleRequests = () => bffRequests.filter((path) => path === fixtureVehiclesPath).length;
  // Lets a poll already in flight when the picker opened land before the snapshot.
  await delay(1_000);
  const pollsBeforePicker = vehicleRequests();
  await delay(9_000);
  assert.equal(vehicleRequests(), pollsBeforePicker, 'Vehicle polling must pause while the route picker covers the map');
  console.log('PASS Vehicle polling pauses behind the route picker');
  await waitFor('Route picker restores the committed selection', `${routePressed(fixtureRouteId, true)} && ${routePressed(otherRouteId, false)}`);
  const recentChip = `${testId('recent-route-option')}[data-route-id="${fixtureRouteId}"]`;
  const recentLabel = `document.querySelector('${recentChip} .recent-route-chip-label')`;
  await waitFor('A confirmed route returns as a route-coloured recent chip', `${visible(recentChip)}
    && document.querySelector('${recentChip}').getBoundingClientRect().width < 80 && ${recentLabel}.textContent === 'D1'
    && getComputedStyle(${recentLabel}).backgroundColor === '${fixtureRouteCss}' && !document.querySelector('.routes-recent .route-option')`);
  await tap(routeOption(fixtureRouteId));
  await waitFor('Tapping a selected route removes it from the draft', `${routePressed(fixtureRouteId, false)}
    && document.querySelector('${recentChip}')?.getAttribute('aria-pressed') === 'false' && getComputedStyle(${recentLabel}).backgroundColor !== '${fixtureRouteCss}'`);
  const recentRouteEvents = () => analyticsRequests.filter((event) => event.recentRoutesUsed);
  assert.equal(recentRouteEvents().length, 0, 'Rendering Recent and toggling the same route in the catalog are not Recent use');
  await tap(recentChip);
  await waitFor('Tapping Recent records use', () => recentRouteEvents().length === 1);
  await waitFor('Tapping Recent also selects the route', routePressed(fixtureRouteId, true));
  await tap(recentChip);
  await waitFor('The same Recent chip can deselect the route', routePressed(fixtureRouteId, false));
  await tap(routeOption(otherRouteId));
  await waitFor('The second route can be added to the draft', routePressed(otherRouteId, true));
  await tap(testId('cancel-routes'));
  await waitFor('Cancel returns to the map with the committed route', async () =>
    await evaluate(`${mapScreen} && !${routesScreen}`) && await mapContainsColor(fixtureRouteColor, 75));
  await waitFor('Vehicle polling resumes after the route picker closes', () => vehicleRequests() > pollsBeforePicker);
  assert.equal(routeSelectionEvents().length, 1, 'Only the explicit confirmation records routes_selected');
  assert.equal(recentRouteEvents().length, 1, 'Recent use is recorded only once per session');

  const timeOrigin = await evaluate('performance.timeOrigin');
  await send('Page.reload');
  await waitFor('Reload restores the selected city', `performance.timeOrigin !== ${timeOrigin} && ${mapScreen} && ${panelCollapsed}`);
  await waitFor('Reload preserves the compact planner button', compactPlanner);
  await waitFor('Reload restores the selected route geometry', () => mapContainsColor(fixtureRouteColor, 75));
  await waitFor('The restored route has a live vehicle before opening the picker', `${vehicleSummary}.includes('D1: 1, live')`);
  await tap(testId('open-routes'));
  await waitFor('Only the confirmed route persists after reload', `${routePressed(fixtureRouteId, true)} && ${routePressed(otherRouteId, false)}`);
  await tap(routeOption(otherRouteId));
  await waitFor('A route can be added to the draft before Telegram back', routePressed(otherRouteId, true));
  await waitFor('Telegram BackButton handles the route picker', `${backVisible} && typeof window.__telegramSmoke.backHandler === 'function'`);
  await evaluate('window.__telegramSmoke.backHandler(); true');
  await waitFor('Telegram back closes the route picker', `${mapScreen} && !${routesScreen} && window.__telegramSmoke?.backVisible === false`);
  await tap(testId('open-routes'));
  await waitFor('Telegram back discards the route draft', `${routePressed(fixtureRouteId, true)} && ${routePressed(otherRouteId, false)}`);
  const incomingVehicles = Promise.withResolvers();
  fixtureControl.vehicleHold = incomingVehicles.promise;
  try {
    await tap(testId('cancel-routes'));
    await waitFor('The map keeps the live route while the next vehicle response is pending',
      `${mapScreen} && !${routesScreen} && ${visible(testId('remove-route'))}
      && ${vehicleSummary}.includes('D1: 1, live') && !document.querySelector('${testId('vehicle-status')}')`);
    await waitFor('The retained vehicle stays on the canvas before the next response', () => mapContainsColor(vehicleHeadlightColor, 6));
    const removePoint = await touchTarget(testId('remove-route'));
    fixtureControl.staleVehicles = true;
    incomingVehicles.resolve();
    await waitFor('The background response updates the retained vehicle status', `${vehicleSummary}.includes('showing older positions')`);
    assert.deepEqual(await touchTarget(testId('remove-route')), removePoint, 'The vehicle status must not move the route action');
    await tapAt(removePoint);
  } finally {
    fixtureControl.staleVehicles = false;
    fixtureControl.vehicleHold = null;
    incomingVehicles.resolve();
  }
  await waitFor('Removing the route clears its chip', `!${visible(testId('route-legend'))}`);
  await tap(testId('change-city'));
  await waitFor('Change-city action reopens city choices', `${cityScreen} && ${visible(cityOption(otherCityId))} && !${visible(testId('change-city'))}`);

  for (const id of hiddenCreditCityIds) {
    await tap(cityOption(id));
    await waitFor(`City selection enables confirmation for ${id}`, canConfirmCity);
    await tap(confirmCity);
    await waitFor(`The map for ${id} opens`, () => bffRequests.includes(`/v1/cities/${id}/stops/nearby`));
    assert.equal(await evaluate(`!!document.querySelector('.map-credits a')`), false, `The map must hide the credit for ${id}`);
    await waitFor(`Tile attribution stays visible for ${id}`, `${mapScreen} && ${tileAttribution}`);
    await tap(testId('change-city'));
    await waitFor('City selection reopens', visible(cityOption(otherCityId)));
  }

  const requestsBeforeVectorFailure = bffRequests.length;
  fixtureControl.failVectorTile = true;
  await tap(cityOption(otherCityId));
  await waitFor('Second city enables confirmation for the vector map', canConfirmCity);
  await tap(confirmCity);
  await waitFor('The localized map requests a vector tile from the same origin',
    () => bffRequests.slice(requestsBeforeVectorFailure).some((path) => path.startsWith('/v1/map/vector/')));
  await waitFor('A failed vector tile falls back to the local style', () => mapContainsColor(fallbackMapColor, 2_000));
  fixtureControl.failVectorTile = false;
  await tap(testId('change-city'));
  await waitFor('City selection reopens after the vector fallback', visible(cityOption(otherCityId)));

  fixtureControl.failStyle = true;
  await tap(cityOption(otherCityId));
  await waitFor('Second city enables confirmation', canConfirmCity);
  await tap(confirmCity);
  await waitFor('Second city opens a fresh map', `${mapScreen} && ${visible('.maplibregl-canvas')} && ${panelCollapsed}`);
  await waitFor('The city switch shows the newly selected city', `document.querySelector('${testId('change-city')}')?.textContent.trim() === 'Batumi'`);
  await waitFor('An unavailable BFF style falls back to the local map style', () => mapContainsColor(fallbackMapColor, 2_000));
  fixtureControl.failStyle = false;
  await evaluate(`window.dispatchEvent(new Event('online')); true`);
  await waitFor('The BFF style is retried when the network returns', () => mapContainsColor(fixtureTileColor, 2_000));
  await waitFor('Second city requests its own nearby stops', () => bffRequests.includes(`/v1/cities/${otherCityId}/stops/nearby`));
  await waitFor('An empty area is reported on the map, not in a list', `${visible(testId('map-content-status'))} && ${panelCollapsed}`);

  await tap(openRoutes);
  await waitFor('Batumi has a route to select before planning', routePressed(selectedPlannerRouteId, false));
  await tap(routeOption(selectedPlannerRouteId));
  await waitFor('The route is selected in the draft', routePressed(selectedPlannerRouteId, true));
  await tap(testId('confirm-routes'));
  await waitFor('The selected route line is visible before planning', () => mapContainsColor(plannerRouteColors.orange, 75));

  const plannerStarts = () => analyticsRequests.filter((event) => event.journeyPlanning);
  await tap(openPlanner);
  await waitFor('The map launcher opens an empty planner and gives it the map controls',
    `${visible(testId('planner-panel'))} && !${visible(openPlanner)} && !${visible(openRoutes)}
    && ${visible(testId('planner-pick-origin'))} && !${visible(testId('planner-pick-destination'))}
    && document.querySelector('${testId('planner-find')}')?.disabled === true`);
  await waitFor('Opening the planner from the launcher records one start', () => plannerStarts().length === 1);
  assert.equal(plannerStarts()[0].journeyPlanning.source, 'map_button');
  await waitFor('Planning hides the selected route line', async () => !(await mapContainsColor(plannerRouteColors.orange, 1)));
  await tap(testId('planner-pick-origin'));
  await waitFor('Point picking keeps the selected route line hidden', async () =>
    await evaluate(visible(testId('map-point-target'))) && !(await mapContainsColor(plannerRouteColors.orange, 1)));
  await evaluate('window.__telegramSmoke.backHandler(); true');
  await waitFor('Back returns to the planner form', visible(testId('planner-panel')));
  await tap(testId('planner-close'));
  await waitFor('Closing the planner restores the compact launcher and routes', `${compactPlanner} && ${visible(openRoutes)}`);
  await waitFor('The selected route line returns after planning', () => mapContainsColor(plannerRouteColors.orange, 75));
  await tap(`${testId('route-legend')}[data-route-id="${selectedPlannerRouteId}"] ${testId('remove-route')}`);
  await waitFor('The route can still be removed after planning', `!${visible(testId('route-legend'))}`);

  const planner = plannerSmoke({ send, evaluate, waitFor, tap, visible, testId, mapContainsColor, analyzeMap, bffRequests });
  await planner.pointToPoint(() => evaluate('window.__telegramSmoke.backHandler(); true'));
  await waitFor('Opening the planner from a long press records another start', () => plannerStarts().length === 2);
  assert.equal(plannerStarts()[1].journeyPlanning.source, 'long_press');
  assert.deepEqual(Object.keys(plannerStarts()[1].journeyPlanning).sort(), ['eventId', 'source']);
  await planner.beforeStyleLoads();
  await planner.duringStyleSwap();
  await waitFor('Both planner launches after a page reload are recorded', () => plannerStarts().length === 4);
  await planner.unavailable();
  await waitFor('Reopening the planner in the same session records another start', () => plannerStarts().length === 5);
  assert.equal(plannerStarts()[4].sessionId, plannerStarts()[3].sessionId);
  assert.equal(new Set(plannerStarts().map((event) => event.journeyPlanning.eventId)).size, 5);

  const locationButton = testId('my-location');
  const permissionIs = (value) => `document.querySelector('${locationButton}')?.dataset.permission === '${value}'`;
  await waitFor('My location starts by asking for access', `${visible(locationButton)} && ${permissionIs('notDetermined')}`);
  await tap(locationButton);
  await waitFor('A Telegram denial asks the user to open settings', `${permissionIs('settingsRequired')} && ${visible(testId('location-status'))}`);
  await tap(locationButton);
  await waitFor('The settings action opens Telegram location settings', 'window.__telegramSmoke.settingsOpened === 1');
  const locationActionable = `document.querySelector('${locationButton}')?.disabled === false`;
  await evaluate(`(() => {
    const location = window.__telegramSmoke.location;
    location.granted = true;
    location.available = false;
    location.fix = { latitude: 41.6505, longitude: 41.6395, horizontal_accuracy: 25 };
    window.__telegramSmoke.emit('activated');
    return true;
  })()`);
  await waitFor('Returning from Telegram settings refreshes status and leaves unavailable location retryable',
    `${permissionIs('unavailable')} && ${locationActionable}`);
  await evaluate('window.__telegramSmoke.location.available = true; true');
  await tap(locationButton);
  await waitFor('Retry rechecks Telegram and obtains the location after access was granted',
    `${permissionIs('granted')} && ${locationActionable} && !${visible(testId('location-status'))}`);
  await waitFor('The user location dot draws on the MapLibre canvas', () => mapContainsColor(userLocationDotColor, 20));
  await evaluate('window.__telegramSmoke.location.dropResponse = true; true');
  await tap(locationButton);
  await waitFor('Location is busy during a Telegram request', `!(${locationActionable}) && ${permissionIs('granted')}`);
  await waitFor('A missing Telegram response times out and unlocks the button',
    `${locationActionable} && ${permissionIs('granted')} && ${visible(testId('location-status'))}`);
  await evaluate('window.__telegramSmoke.location.dropResponse = false; true');
  await tap(locationButton);
  await waitFor('Location retry succeeds after a timeout', `${locationActionable} && !${visible(testId('location-status'))}`);

  const zoomIn = testId('zoom-in');
  const zoomOut = testId('zoom-out');
  await waitFor('Zoom controls stack below my location in one column', `(() => {
    const box = (selector) => document.querySelector(selector)?.getBoundingClientRect();
    const location = box('${locationButton}'), plus = box('${zoomIn}'), minus = box('${zoomOut}');
    return Boolean(location && plus && minus && plus.width > 0 && location.bottom <= plus.top && plus.bottom <= minus.top
      && Math.abs(location.right - plus.right) < 1 && Math.abs(plus.right - minus.right) < 1);
  })()`);
  const tileZoomsSince = (start) => bffRequests.slice(start)
    .filter((path) => path.startsWith('/v1/map/vector/')).map((path) => Number(path.split('/')[4]));
  const settledTileZoom = tileZoomsSince(0).at(-1);
  const beforeZoomIn = bffRequests.length;
  try {
    assert.equal(await evaluate(`window.__smokeTouchEvent = window.TouchEvent;
      delete window.TouchEvent;
      typeof TouchEvent`), 'undefined');
    await tap(zoomIn);
    await tap(zoomIn);
    await waitFor('Zoom buttons load deeper tiles without the TouchEvent constructor',
      () => tileZoomsSince(beforeZoomIn).includes(settledTileZoom + 2));
  } finally {
    await evaluate('window.TouchEvent = window.__smokeTouchEvent; delete window.__smokeTouchEvent');
  }
  // Lower tile levels are already cached, so zoom-out is measured by the metre-sized accuracy halo.
  const accuracyHaloPixels = () => analyzeMap(`
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.abs(pixels[i] - 27) <= 4 && Math.abs(pixels[i + 1] - 169) <= 4 && Math.abs(pixels[i + 2] - 145) <= 4) count++;
    }
    return count;`);
  await delay(600);
  const zoomedInHalo = await accuracyHaloPixels();
  for (let step = 0; step < 4; step++) await tap(zoomOut);
  await waitFor('Zoom-out taps shrink the accuracy halo', async () => (await accuracyHaloPixels()) * 16 < zoomedInHalo);

  const telegramSession = analyticsRequests
    .filter((event) => event.client === 'telegram_mini_app' && event.zoomType === 'button').at(-1)?.sessionId;
  assert.ok(telegramSession);
  assert.equal(analyticsRequests.filter((event) => event.sessionId === telegramSession && event.zoomType === 'button').length, 1);

  const telegramZooms = (type) => analyticsRequests.filter((event) =>
    event.sessionId === telegramSession && event.zoomType === type);
  const gesturePoint = await evaluate(`(() => {
    const rect = document.querySelector('.maplibregl-canvas').getBoundingClientRect();
    return { x: rect.left + rect.width / 3, y: rect.top + rect.height / 3 };
  })()`);
  for (let index = 0; index < 2; index++) {
    await tapAt(gesturePoint);
    await tapAt(gesturePoint);
    await delay(400);
  }
  await waitFor('A double-tap records its own zoom type once', () => telegramZooms('finger_double_tap').length === 1);

  const fingers = (span) => [
    { id: 1, x: gesturePoint.x - span, y: gesturePoint.y },
    { id: 2, x: gesturePoint.x + span, y: gesturePoint.y },
  ];
  for (let index = 0; index < 2; index++) {
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(15) });
    await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(35) });
    await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(55) });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await delay(400);
  }
  await waitFor('A two-finger pinch records its own zoom type once', () => telegramZooms('finger_pinch').length === 1);
  assert.deepEqual(analyticsRequests.filter((event) => event.sessionId === telegramSession && event.zoomType)
    .map((event) => event.zoomType), ['button', 'finger_double_tap', 'finger_pinch']);

  // Outside Telegram the same flow runs on navigator.geolocation.
  fixtureControl.telegram = false;
  await devTools.send('Browser.grantPermissions', { origin, permissions: ['geolocation'] });
  await send('Emulation.setGeolocationOverride', { latitude: 41.6512, longitude: 41.6402, accuracy: 30 });
  const browserTimeOrigin = await evaluate('performance.timeOrigin');
  const requestsBeforeBrowserReload = bffRequests.length;
  await send('Page.reload');
  await waitFor('A plain browser reopens the map without Telegram', `performance.timeOrigin !== ${browserTimeOrigin} && !window.Telegram && ${mapScreen} && !${cityScreen}`);
  await waitFor('The browser opening records its own analytics client', () => analyticsRequests.some(
    (event) => event.client === 'web' && event.zoomType == null,
  ));
  const browserOpening = analyticsRequests.find((event) => event.client === 'web');
  const telegramOpening = analyticsRequests.find((event) => event.client === 'telegram_mini_app');
  assert.notEqual(browserOpening.sessionId, telegramOpening.sessionId);
  assert.equal(browserOpening.deviceId, telegramOpening.deviceId);
  await waitFor('The browser restores the most recently chosen city', () =>
    bffRequests.slice(requestsBeforeBrowserReload).includes(`/v1/cities/${otherCityId}/stops/nearby`));
  await waitFor('Previously granted browser geolocation locates the user on open', `${permissionIs('granted')} && !${visible(testId('location-status'))}`);
  await waitFor('The browser location dot draws on the MapLibre canvas', () => mapContainsColor(userLocationDotColor, 20));
  await planner.fromMyLocation({ latitude: 41.6512, longitude: 41.6402 });
  await devTools.send('Browser.setPermission', { origin, permission: { name: 'geolocation' }, setting: 'denied' });
  await evaluate(`document.dispatchEvent(new Event('visibilitychange')); true`);
  await waitFor('The browser reports the denied location', permissionIs('denied'));
  await planner.deniedLocation();

  for (const path of ['/v1/cities', '/v1/map/style.json', `/v1/cities/${fixtureCityId}/stops/nearby`, `/v1/cities/${fixtureCityId}/stops/${fixtureStopId}/arrivals`, fixtureShapePath]) {
    assert.ok(bffRequests.includes(path), `Expected a BFF request for ${path}`);
  }
  assert.ok(workerResponses.every((status) => status === 200), 'MapLibre worker requests must serve the built asset');
  assert.ok(bffRequests.some((path) => path.startsWith('/v1/map/vector/')), 'Expected a BFF request for a vector tile');
  assert.ok(!bffRequests.includes(otherShapePath), 'Cancel must not request geometry for an uncommitted route');
  assert.ok(bffRequests.includes(fixtureVehiclesPath), 'Expected a BFF request for live vehicles');
  assert.deepEqual(errors, [], 'Browser reported uncaught errors');
  console.log('Telegram Mini App Chromium smoke passed');
} catch (error) {
  if (errors.length) console.error('Browser errors:', errors);
  throw error;
} finally {
  runtimeHold.resolve();
  await devTools.close();
  await new Promise((done) => server.close(done));
  await rm(profile, { recursive: true, force: true });
}

async function startFixtureServer() {
  let origin;
  let fixture;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin).href;
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { status, type, body } = await fixture({ url, method: request.method, body: Buffer.concat(chunks).toString('utf8') });
      if (/\/maplibre-gl-worker[^/]*\.m?js$/.test(new URL(url).pathname)) workerResponses.push(status);
      response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
    } catch (error) {
      errors.push(error.message);
      response.writeHead(500).end();
    }
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  fixture = browserFixture(dist, bffRequests, origin);
  return { server, origin, fixture };
}

async function fulfill(send, { requestId, request }, fixture) {
  const response = await fixture(request);
  await send('Fetch.fulfillRequest', {
    requestId,
    responseCode: response.status,
    responseHeaders: [{ name: 'Content-Type', value: response.type }, { name: 'Cache-Control', value: 'no-store' }],
    body: Buffer.from(response.body).toString('base64'),
  });
}

function startChrome(executable, profile) {
  const args = [
    '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-dev-shm-usage', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  ];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  const processHandle = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let sequence = 0;
  let buffer = '';
  let stderr = '';
  let failure;
  let onEvent = () => {};

  function fail(error) {
    failure ??= error;
    for (const { reject } of pending.values()) reject(failure);
    pending.clear();
  }

  processHandle.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-1000); });
  processHandle.on('error', fail);
  processHandle.stdio[3].on('error', fail);
  processHandle.stdio[4].on('error', fail);
  const closed = new Promise((done) => {
    processHandle.on('close', (code, signal) => {
      fail(new Error(`Chrome closed (${code ?? signal}). ${stderr.trim()}`));
      done();
    });
  });
  processHandle.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    const messages = (buffer + chunk).split('\0');
    buffer = messages.pop();
    for (const message of messages) {
      if (!message) continue;
      const payload = JSON.parse(message);
      const response = pending.get(payload.id);
      if (response) {
        pending.delete(payload.id);
        if (payload.error) response.reject(new Error(payload.error.message));
        else response.resolve(payload.result);
      } else if (payload.method) {
        onEvent(payload);
      }
    }
  });

  return {
    onEvent(handler) { onEvent = handler; },
    send(method, params, sessionId) {
      if (failure) return Promise.reject(failure);
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Chrome timed out handling ${method}. ${stderr.trim()}`));
        }, 12_000);
        pending.set(id, {
          resolve(result) { clearTimeout(timer); resolve(result); },
          reject(error) { clearTimeout(timer); reject(error); },
        });
        processHandle.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      });
    },
    async close() {
      processHandle.kill();
      await Promise.race([closed, delay(2_000, undefined, { ref: false })]);
    },
  };
}
