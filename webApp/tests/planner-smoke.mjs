import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fallbackMapColor, fixtureControl, fixtureTileColor, otherCityId, planRequests, plannerRouteColors } from './browser-fixtures.mjs';

const planPath = `/v1/cities/${otherCityId}/journeys/plan`;
const requestKeys = ['from', 'locale', 'maxTransfers', 'to', 'transferBufferSeconds'];
const optionCount = 4;
// The shared label palette (JourneyLabelUi), as the browser reports computed colours.
const labelColors = {
  optimal: 'rgb(0, 121, 107)', fastest: 'rgb(194, 65, 12)', leastWalking: 'rgb(29, 78, 216)', noTransfers: 'rgb(109, 40, 217)',
};
// The retired static highlight; it must never come back next to the route-coloured pulse.
const retiredHaloColor = [255, 195, 0];

// Shared smoke helpers from smoke.mjs.
export function plannerSmoke({ send, evaluate, waitFor, tap, visible, testId, mapContainsColor, analyzeMap, bffRequests }) {
  const panel = visible(testId('planner-panel'));
  const options = `document.querySelectorAll('${testId('planner-option')}')`;
  const optionText = (index) => `(${options}[${index}]?.textContent ?? '')`;
  const statusText = `(document.querySelector('${testId('planner-status')}')?.textContent ?? '')`;
  const card = (id) => `${testId('planner-option')}[data-option-id="batumi:fixture:journey:${id}"]`;
  const nearestText = `(document.querySelector('${testId('planner-nearest')}')?.textContent ?? '')`;
  const pressed = (selector) => `document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-pressed') === 'true'`;
  const endpoint = (side) => `document.querySelector('${testId(`planner-${side}-value`)}')?.textContent`;
  const expanded = (side) => `document.querySelector('${testId(`planner-${side}-toggle`)}')?.getAttribute('aria-expanded') === 'true'`;
  const picker = visible(testId('map-point-picker'));
  const confirmPoint = `document.querySelector('${testId('map-point-confirm')}')`;
  async function findRoute() {
    await waitFor('Both points are ready to plan', `document.querySelector('${testId('planner-find')}')?.disabled === false`);
    await tap(testId('planner-find'));
  }

  async function mapPoint(x, y) {
    return evaluate(`(() => {
      const bounds = document.querySelector('.maplibregl-canvas').getBoundingClientRect();
      return { x: bounds.left + bounds.width * ${x}, y: bounds.top + bounds.height * ${y} };
    })()`);
  }

  // A held touch without movement, as on a phone; MapLibre must not treat it as a tap on a stop.
  async function longPress(x, y) {
    const point = await mapPoint(x, y);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await delay(700);
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  async function longPressAndChoose(x, y, choice) {
    await longPress(x, y);
    await waitFor(`Long press offers ${choice}`, visible(testId(choice)));
    await tap(testId(choice));
  }

  async function chooseMapPoint() {
    await waitFor('The map point can be confirmed', `${picker} && ${confirmPoint}?.disabled === false`);
    await tap(testId('map-point-confirm'));
  }

  function holdStyle() {
    let release;
    fixtureControl.styleHold = new Promise((resolve) => { release = resolve; });
    return () => {
      fixtureControl.styleHold = null;
      release();
    };
  }

  // Without a camera fitted to the answer its line spans about half the map; fitted, about three quarters.
  async function planCloseTogether() {
    await longPressAndChoose(0.35, 0.5, 'planner-route-here');
    await waitFor('The planner waits for the start point', `${endpoint('origin')} === 'Not chosen'`);
    await longPress(0.65, 0.5);
    await waitFor('The plan answers', `${options}.length === ${optionCount}`);
  }

  function framedRoute() {
    return analyzeMap(`
      const [red, green, blue] = ${JSON.stringify(plannerRouteColors.orange)};
      let count = 0, minX = Infinity, maxX = -Infinity;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - red) <= 3 && Math.abs(pixels[i + 1] - green) <= 3 && Math.abs(pixels[i + 2] - blue) <= 3) {
          const x = (i / 4) % width;
          count++;
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
        }
      }
      return count >= 75 && (maxX - minX) / width >= 0.65;`);
  }

  async function closePlanner() {
    if (await evaluate(`Boolean(document.querySelector('${testId('planner-edit')}'))`)) await tap(testId('planner-edit'));
    await tap(testId('planner-close'));
    await waitFor('The planner closes', `!${panel}`);
  }

  // Translucent route-coloured discs over the plain tiles: one pulsing halo per highlighted bus.
  // Opaque route lines and their anti-aliased edges are thin, so only round blobs count.
  function haloBlobs(color) {
    return analyzeMap(`
      const route = ${JSON.stringify(color)}, tile = ${JSON.stringify(fixtureTileColor)};
      const delta = route.map((value, index) => value - tile[index]);
      const length = Math.hypot(...delta);
      const step = 2, columns = Math.ceil(width / step), rows = Math.ceil(pixels.length / 4 / width / step);
      const mask = new Uint8Array(columns * rows);
      for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
        const i = ((y * step) * width + x * step) * 4;
        const offset = [0, 1, 2].map((index) => pixels[i + index] - tile[index]);
        const alpha = offset.reduce((sum, value, index) => sum + value * delta[index], 0) / length / length;
        if (alpha < 0.05 || alpha > 0.6) continue;
        if (Math.hypot(...offset.map((value, index) => value - alpha * delta[index])) > 6) continue;
        mask[y * columns + x] = 1;
      }
      const blobs = [];
      for (let start = 0; start < mask.length; start++) {
        if (mask[start] !== 1) continue;
        let size = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        const queue = [start];
        mask[start] = 2;
        while (queue.length) {
          const cell = queue.pop();
          size++;
          const x = cell % columns, y = Math.floor(cell / columns);
          minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy, next = ny * columns + nx;
            if (nx >= 0 && ny >= 0 && nx < columns && ny < rows && mask[next] === 1) { mask[next] = 2; queue.push(next); }
          }
        }
        blobs.push({ size, width: maxX - minX + 1, height: maxY - minY + 1 });
      }
      return blobs;`);
  }

  async function highlightedBuses() {
    const retired = await mapContainsColor(retiredHaloColor, 20);
    let count = 0;
    for (const color of Object.values(plannerRouteColors)) {
      const blobs = await haloBlobs(color);
      count += blobs.filter((blob) => blob.size >= 60 && blob.width >= 12 && blob.height >= 12
        && blob.width / blob.height < 2.2 && blob.height / blob.width < 2.2).length;
    }
    return retired ? -1 : count;
  }

  async function labelsAndItineraries() {
    return evaluate(`Array.from(${options}).map((option) => ({
      labels: Array.from(option.querySelectorAll('${testId('planner-label')}'))
        .map((label) => [label.dataset.label, label.textContent, getComputedStyle(label).backgroundColor]),
      pills: Array.from(option.querySelectorAll('${testId('planner-route-pill')}')).map((pill) => pill.textContent),
      walks: option.querySelectorAll('${testId('planner-itinerary')} ${testId('planner-glyph-walk')}').length,
      walkSteps: Array.from(option.querySelectorAll('${testId('planner-leg-walk-icon')}'))
        .map((icon) => icon.querySelectorAll('${testId('planner-glyph-walk')}').length),
      dottedWalks: Array.from(option.querySelectorAll('${testId('planner-leg-walk-icon')}')).map((icon) => ({
        display: getComputedStyle(icon).display,
        before: getComputedStyle(icon, '::before').borderTopStyle,
        after: getComputedStyle(icon, '::after').borderTopStyle,
      })),
      spoken: option.querySelector('${testId('planner-itinerary')} .visually-hidden')?.textContent,
    }))`);
  }

  async function assertBadgesCentered(container) {
    const offsets = await evaluate(`(async () => {
      const badges = [...document.querySelectorAll('${container} .planner-endpoint-badge')];
      return Promise.all(badges.map(async badge => {
        const svg = badge.querySelector('svg');
        if (!svg) return { letter: badge.textContent, missingGlyph: true };
        const circle = badge.getBoundingClientRect(), glyph = svg.getBoundingClientRect();
        const image = new Image();
        const copy = svg.cloneNode(true);
        copy.setAttribute('width', '128'); copy.setAttribute('height', '128');
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy));
        await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 128;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, 128, 128).data;
        let left = 128, right = -1, top = 128, bottom = -1;
        for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
          if (pixels[(y * 128 + x) * 4 + 3] < 32) continue;
          left = Math.min(left, x); right = Math.max(right, x);
          top = Math.min(top, y); bottom = Math.max(bottom, y);
        }
        return { letter: badge.textContent, painted: right >= left,
          x: glyph.x + glyph.width / 2 - circle.x - circle.width / 2 + ((left + right) / 2 - 63.5) * glyph.width / 128,
          y: glyph.y + glyph.height / 2 - circle.y - circle.height / 2 + ((top + bottom) / 2 - 63.5) * glyph.height / 128 };
      }));
    })()`);
    assert.deepEqual(offsets.map(item => item.letter), ['A', 'B']);
    assert.ok(offsets.every(item => item.painted && Math.abs(item.x) <= 0.25 && Math.abs(item.y) <= 0.25),
      `Visible A/B glyphs must be centred in ${container}: ${JSON.stringify(offsets)}`);
  }

  function isRounded(point) {
    return [point.latitude, point.longitude].every((value) => Math.abs(value * 1e4 - Math.round(value * 1e4)) < 1e-6);
  }

  function assertPrivateRequest(request) {
    assert.deepEqual(Object.keys(request).sort(), requestKeys, 'The plan body must not say which side is the device location');
    assert.ok(isRounded(request.from) && isRounded(request.to), `Plan points must be rounded to 4 decimals: ${JSON.stringify(request)}`);
  }

  return {
    /** Point-to-point planning without any location permission, on a city with tripPlanning. */
    async pointToPoint(telegramBack) {
      fixtureControl.boardingBusOutsidePlan = true;
      await longPress(0.3, 0.65);
      await waitFor('A dropped pin opens the trip actions', `${visible(testId('planner-pin-card'))}
        && Boolean(document.querySelector('${testId('planner-dropped-pin')} svg path'))`);
      assert.deepEqual(await evaluate(`[...document.querySelectorAll('${testId('planner-pin-card')} button')]
        .map(button => [button.querySelector('.planner-endpoint-badge')?.textContent, button.lastElementChild?.textContent])`),
      [['A', 'From here'], ['B', 'To here']]);
      await assertBadgesCentered(testId('planner-pin-card'));
      await tap(testId('planner-route-here'));
      await waitFor('Route here opens the planner and asks for the start point',
        `${panel} && ${endpoint('origin')} === 'Not chosen' && ${endpoint('destination')} === 'Point on map'
        && ${expanded('origin')} && !(${expanded('destination')}) && !${visible(testId('planner-pick-destination'))}`);
      await assertBadgesCentered(testId('planner-panel'));
      assert.equal(planRequests.length, 0, 'Without a granted location the planner waits for a start point');
      await tap(testId('planner-destination-toggle'));
      await waitFor('Expanding B closes A and highlights the selected map option',
        `${expanded('destination')} && !(${expanded('origin')}) && !${visible(testId('planner-pick-origin'))}
        && ${pressed(testId('planner-pick-destination'))} && !(${pressed(testId('planner-my-location-destination'))})`);
      await tap(testId('planner-destination-toggle'));
      await waitFor('Pressing the expanded summary collapses it', `!(${expanded('destination')}) && !(${expanded('origin')})`);
      await tap(testId('planner-destination-toggle'));
      await tap(testId('planner-pick-destination'));
      await waitFor('The B picker replaces the form', `${picker} && !${panel} && ${confirmPoint}?.textContent.endsWith('B')`);
      await telegramBack();
      await waitFor('Back leaves both endpoints as they were', `${panel} && !${picker}
        && ${endpoint('origin')} === 'Not chosen' && ${endpoint('destination')} === 'Point on map' && ${expanded('destination')}`);
      await tap(testId('planner-origin-toggle'));
      await tap(testId('planner-pick-origin'));
      await waitFor('The A picker replaces the form', `${picker} && !${panel} && ${confirmPoint}?.textContent.endsWith('A')`);
      const target = `document.querySelector('${testId('map-point-target')}').getBoundingClientRect().toJSON()`;
      const beforeDrag = await evaluate(target);
      const start = await mapPoint(0.4, 0.6);
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
      await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x - 115, y: start.y + 85 }] });
      await waitFor('Confirmation pauses while the camera moves', `${confirmPoint}?.disabled === true`);
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      assert.deepEqual(await evaluate(target), beforeDrag, 'Dragging the map leaves the marker fixed');
      await chooseMapPoint();
      await waitFor('Confirming the second endpoint opens route options automatically',
        `${panel} && !${picker} && ${options}.length === ${optionCount} && ${optionText(0)}.includes('≈ 21 min')
          && ${optionText(0)}.includes('Walk to the stop: 300 m · 4 min')
          && ${optionText(0)}.includes('Walk to the destination: 300 m · 4 min')
          && ${optionText(0)}.includes('6 stops · 11 min')
          && ${visible(testId('planner-disclaimer'))}`);
      await assertBadgesCentered('.planner-results-header');
      const resultsLayout = await evaluate(`(() => {
        const header = document.querySelector('.planner-results-header');
        const edit = header.querySelector('${testId('planner-edit')}');
        const chip = header.querySelector('.planner-endpoint-chip');
        const body = document.querySelector('.planner-results-body');
        const firstCard = ${options}[0];
        const headerTop = header.getBoundingClientRect().top;
        const cardTop = firstCard.getBoundingClientRect().top;
        body.scrollTop = body.scrollHeight;
        const layout = {
          editGap: chip.getBoundingClientRect().left - edit.getBoundingClientRect().right,
          headerStayedVisible: header.getBoundingClientRect().top === headerTop,
          optionsScrolled: body.scrollTop > 0 && firstCard.getBoundingClientRect().top < cardTop,
        };
        body.scrollTop = 0;
        return layout;
      })()`);
      assert.deepEqual(resultsLayout, { editGap: 10, headerStayedVisible: true, optionsScrolled: true });
      assert.equal(await evaluate(`document.querySelectorAll('${testId('planner-mode')}').length`), 0, 'Mode chips are gone');
      const cards = await labelsAndItineraries();
      assert.deepEqual(cards.map((option) => option.labels), [
        [['optimal', 'Best', labelColors.optimal], ['fastest', 'Fastest', labelColors.fastest]],
        [['noTransfers', 'No transfers', labelColors.noTransfers]],
        [['leastWalking', 'Least walking', labelColors.leastWalking]],
        [],
      ], 'Labels keep their fixed order and colours; an unknown label is dropped');
      assert.deepEqual(cards.map((option) => option.pills), [[], ['B12'], ['B12', 'B7'], []]);
      assert.deepEqual(cards.map((option) => option.walks), [0, 2, 3, 1]);
      assert.ok(cards[0].walkSteps.length > 0 && cards[0].walkSteps.every((count) => count === 1),
        `Every walking step draws a walker on its dotted line: ${JSON.stringify(cards.map((option) => option.walkSteps))}`);
      assert.ok(cards.every((option) => option.dottedWalks.every((icon) => icon.display === 'flex'
        && icon.before === 'dotted' && icon.after === 'dotted')),
      `Each walker has dotted lines on both sides: ${JSON.stringify(cards.map((option) => option.dottedWalks))}`);
      assert.ok(!(await evaluate(`${optionText(1)}.includes('Estimated') || ${optionText(1)}.includes('estimate')`)),
        'Estimated timing and waiting do not show an estimate label');
      assert.ok(!(await evaluate(`Array.from(document.querySelectorAll('.planner-option-summary'))
        .some((summary) => /Live buses|Partly live/.test(summary.textContent))`)),
      'The card summary does not repeat live bus status');
      assert.ok(!(await evaluate(`${optionText(0)}.includes('live bus')`)), 'The journey does not show technical live status');
      assert.equal(cards[2].spoken, 'Walk, then bus B12, then walk, then bus B7, then walk.');
      await waitFor('The first ride lists both arrivals and the camera includes only its planned bus',
        async () => await evaluate(`${nearestText} === 'In: 3, 11 min'
          && document.querySelector('${testId('planner-nearest')}')?.closest('.planner-leg-ride') !== null
          && document.querySelector('${testId('planner-nearest')}')?.parentElement?.firstElementChild?.dataset.testid === 'planner-nearest'
          && getComputedStyle(document.querySelector('${testId('planner-nearest')}')).fontWeight === '500'
          && !${optionText(0)}.includes('In about 2 min')`) && await highlightedBuses() === 1);
      const arrivalTypography = (selector) => evaluate(`(() => {
        const style = getComputedStyle(document.querySelector(${JSON.stringify(selector)}));
        return [style.fontFamily, style.fontSize, style.fontWeight];
      })()`);
      const liveTypography = await arrivalTypography(testId('planner-nearest'));
      assert.equal(planRequests.length, 1);
      assertPrivateRequest(planRequests[0]);
      assert.equal(bffRequests.filter((path) => path === planPath).length, 1);
      await waitFor('The selected option draws its route-coloured line on the canvas',
        () => mapContainsColor(plannerRouteColors.orange, 75));

      await tap(card('transfer'));
      await waitFor('Selecting another option redraws its lines without buses',
        async () => await evaluate(`${pressed(card('transfer'))} && !document.querySelector('${testId('planner-nearest')}')
          && ${optionText(2)}.includes('Walk to the transfer') && ${optionText(2)}.includes('In about 4 min')`)
          && await mapContainsColor(plannerRouteColors.yellow, 75) && await highlightedBuses() === 0);
      assert.deepEqual(await arrivalTypography(`${card('transfer')} .planner-arrival-time`), liveTypography);
      await tap(card('walk'));
      await waitFor('A walk-only option shows no buses',
        async () => await evaluate(`${pressed(card('walk'))} && !document.querySelector('${testId('planner-nearest')}')`)
          && await highlightedBuses() === 0);

      await telegramBack();
      await waitFor('Telegram Back returns to both endpoints without starting another plan',
        `${endpoint('origin')} === 'Point on map' && ${endpoint('destination')} === 'Point on map' && ${options}.length === 0`);
      await tap(testId('planner-swap'));
      assert.equal(planRequests.length, 1, 'Swapping points does not request a plan');
      await findRoute();
      await waitFor('Find route plans in the other direction', () => planRequests.length === 2);
      assert.deepEqual([planRequests[1].from, planRequests[1].to], [planRequests[0].to, planRequests[0].from]);
      await waitFor('Swapped options arrive', `${options}.length === ${optionCount}`);

      await tap(testId('planner-edit'));
      await tap(testId('planner-clear'));
      await waitFor('Clear drops the options and the planned lines',
        async () => await evaluate(`${options}.length === 0 && ${endpoint('origin')} === 'Not chosen' && ${endpoint('destination')} === 'Not chosen'
          && ${expanded('origin')} && !${visible(testId('planner-clear'))} && !${visible(testId('planner-swap'))}`)
          && !(await mapContainsColor(plannerRouteColors.orange, 75)) && !(await mapContainsColor(plannerRouteColors.yellow, 75)));

      await waitFor('Telegram BackButton handles the planner', `window.__telegramSmoke?.backVisible === true`);
      await telegramBack();
      await waitFor('Telegram back closes the planner', `!${panel} && window.__telegramSmoke?.backVisible === false`);
      fixtureControl.boardingBusOutsidePlan = false;
    },

    /** A plan that lands before the map style has loaded is drawn and framed once the style arrives. */
    async beforeStyleLoads() {
      const release = holdStyle();
      const timeOrigin = await evaluate('performance.timeOrigin');
      await send('Page.reload');
      await waitFor('The map reopens while its style is still loading', `performance.timeOrigin !== ${timeOrigin} && ${visible('.maplibregl-canvas')}`);
      await planCloseTogether();
      release();
      await waitFor('A plan made before the style loaded is drawn and framed', framedRoute);
      await closePlanner();
    },

    /** The same while the style is being replaced: a fallback style switching back to the BFF style. */
    async duringStyleSwap() {
      fixtureControl.failStyle = true;
      const timeOrigin = await evaluate('performance.timeOrigin');
      await send('Page.reload');
      await waitFor('The map falls back to its local style', async () =>
        await evaluate(`performance.timeOrigin !== ${timeOrigin}`) && await mapContainsColor(fallbackMapColor, 2_000));
      const release = holdStyle();
      fixtureControl.failStyle = false;
      await evaluate(`window.dispatchEvent(new Event('online')); true`);
      await planCloseTogether();
      release();
      await waitFor('A plan made during a style swap is drawn and framed', framedRoute);
      await closePlanner();
    },

    async unavailable() {
      fixtureControl.planStatus = 501;
      await longPressAndChoose(0.3, 0.65, 'planner-route-from-here');
      await waitFor('Route from here asks for the destination', `${endpoint('destination')} === 'Not chosen'`);
      await longPress(0.7, 0.35);
      await waitFor('A 501 answer shows the unavailable state', `${statusText}.includes("isn't available in this city")`);
      fixtureControl.planStatus = 200;
      await closePlanner();
    },

    /** With access granted, "Route here" starts at the device location; the BFF only sees a rounded point. */
    async fromMyLocation(expected) {
      const before = planRequests.length;
      await longPressAndChoose(0.15, 0.85, 'planner-route-here');
      await waitFor('Route here starts at my location when access is already granted',
        `${panel} && document.querySelector('${testId('planner-origin-value')}')?.textContent === 'My location'`);
      await findRoute();
      await waitFor('The requested plan is shown', `${options}.length === ${optionCount}`);
      assert.deepEqual(await evaluate(`[...document.querySelectorAll('.planner-results-header > *')].map(item => {
        const badge = item.querySelector('.planner-endpoint-badge');
        return badge ? [badge.textContent, getComputedStyle(badge).backgroundColor,
          item.querySelector('.planner-endpoint-chip-label').textContent] : item.textContent.trim();
      })`), ['Edit', ['A', 'rgb(46, 125, 50)', 'Geolocation'], '→', ['B', 'rgb(142, 27, 45)', 'Point']]);
      const request = planRequests.at(-1);
      assert.equal(planRequests.length, before + 1);
      assertPrivateRequest(request);
      assert.deepEqual(request.from, expected);
      await closePlanner();
    },

    /** A denied location still leaves point-to-point planning fully usable. */
    async deniedLocation() {
      const before = planRequests.length;
      await longPressAndChoose(0.15, 0.80, 'planner-route-here');
      await waitFor('Without access the start stays empty', `${panel} && ${endpoint('origin')} === 'Not chosen'`);
      await tap(testId('planner-my-location-origin'));
      await waitFor('Completing the route with current location opens the permission notice automatically',
        `${statusText}.includes('Allow location access') && ${visible(testId('planner-pick-instead'))}`);
      await tap(testId('planner-edit'));
      await waitFor('Choosing current location collapses the endpoint', `${endpoint('origin')} === 'My location'
        && !(${expanded('origin')}) && !(${expanded('destination')})`);
      await tap(testId('planner-origin-toggle'));
      await waitFor('Current location is the only selected method', `${pressed(testId('planner-my-location-origin'))}
        && !(${pressed(testId('planner-pick-origin'))}) && ${visible(testId('planner-my-location-origin'))}`);
      await tap(testId('planner-my-location-origin'));
      await waitFor('Choosing current location again collapses its summary', `!(${expanded('origin')}) && ${endpoint('origin')} === 'My location'`);
      await findRoute();
      await waitFor('A denied My location explains itself and offers a map point',
        `${statusText}.includes('Allow location access') && ${visible(testId('planner-pick-instead'))}`);
      await tap(testId('planner-pick-instead'));
      await chooseMapPoint();
      await findRoute();
      await waitFor('A map point plans despite the denied location', `${options}.length === ${optionCount}`);
      assert.equal(planRequests.length, before + 1);
      assertPrivateRequest(planRequests.at(-1));
      await closePlanner();
    },
  };
}
