#!/usr/bin/env node
// Handwritten test-only mobile BFF fake. It binds loopback only and is never bundled with an app.
import http from "node:http";

const port = Number.parseInt(process.env.STOP_ARRIVALS_FIXTURE_PORT ?? "8080", 10);
// Keep Loading observable across Maestro's Android tap-settle window. Callers can still opt in to
// a different bounded delay, but the default must cover the cross-platform smoke contract.
const arrivalDelayMillis = Number.parseInt(process.env.STOP_ARRIVALS_FIXTURE_DELAY_MS ?? "3000", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("STOP_ARRIVALS_FIXTURE_PORT must be 1..65535");
if (!Number.isInteger(arrivalDelayMillis) || arrivalDelayMillis < 50 || arrivalDelayMillis > 5000) {
  throw new Error("STOP_ARRIVALS_FIXTURE_DELAY_MS must be 50..5000");
}

const city = {
  id: "demo",
  name: { ru: "Демо-город", en: "Demo City", ka: "დემო ქალაქი" },
  center: { latitude: 41.715137, longitude: 44.827096 },
  defaultZoom: 15.5,
  capabilities: {
    routes: true,
    stops: true,
    routeGeometry: false,
    vehiclePositions: false,
    officialArrivals: true,
    tripPlanning: true,
    arrivals: true,
  },
  availability: { readiness: "DEVELOPMENT_FIXTURE", source: "FIXTURE" },
  attribution: [],
};

const route = {
  id: "demo:fixture:route:blue",
  providerId: "handwritten-test-fixture",
  shortName: "D1",
  longName: { ru: "Демо-синий", en: "Demo Blue", ka: "დემო ლურჯი" },
  color: "#0057B8",
  textColor: "#FFFFFF",
  mode: "bus",
  directions: [],
};

const stop = {
  id: "demo:fixture:stop:center",
  providerId: "handwritten-test-center",
  code: "D001",
  name: { ru: "Демо-центр", en: "Demo Center", ka: "დემო ცენტრი" },
  // Native maps anchor the stop icon at its tip. Keep the icon itself over the viewport center.
  position: { latitude: 41.71494, longitude: 44.827096 },
  routeIds: [route.id],
  mode: "bus",
};

function send(response, payload, status = 200) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

function arrivals() {
  const observedAt = new Date().toISOString();
  if (process.env.STOP_ARRIVALS_FIXTURE_MODE === "schedule") {
    return {
      items: [10, 30, 50, 70].map(minutes => ({
        stopId: stop.id,
        routeId: route.id,
        headsign: route.longName,
        scheduledAt: new Date(Date.parse(observedAt) + minutes * 60_000).toISOString(),
        realtime: false,
        cancelled: false,
        source: "SCHEDULE",
      })),
      source: "SCHEDULE",
      observedAt,
      stale: false,
    };
  }
  return {
    items: [{
      stopId: stop.id,
      routeId: route.id,
      headsign: { ru: "Демо-парк", en: "Demo Park", ka: "დემო პარკი" },
      expectedInMinutes: 0,
      realtime: true,
      cancelled: false,
      source: "OFFICIAL_REALTIME",
    }],
    source: "OFFICIAL_REALTIME",
    observedAt,
    stale: false,
  };
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
  if (request.method !== "GET") return send(response, { error: "method not allowed" }, 405);
  switch (url.pathname) {
    case "/healthz":
      return send(response, { status: "ready", mode: "test-only-stop-arrivals-fixture", arrivalDelayMillis });
    case "/v1/cities":
      return send(response, [city]);
    case "/v1/map/style.json":
      return send(response, {
        version: 8,
        sources: {},
        layers: [{ id: "background", type: "background", paint: { "background-color": "#E5EFE7" } }],
      });
    case "/v1/cities/demo/routes":
      return send(response, [route]);
    case "/v1/cities/demo/stops/nearby":
      return send(response, [stop]);
    case "/v1/cities/demo/stops/demo:fixture:stop:center/arrivals":
      return setTimeout(() => send(response, arrivals()), arrivalDelayMillis);
    default:
      return send(response, { error: "test fixture path not implemented" }, 404);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`test-only stop-arrivals fixture ready on 127.0.0.1:${port}`);
});
