import {
  Map as MapLibreMap, NavigationControl, setWorkerUrl, type AddLayerObject, type ExpressionSpecification,
  type GeoJSONSource, type MapMouseEvent, type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { RouteStopStyle } from "@georgia-transit/shared";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url&no-inline";
import type { MapState, MapStopLayer, MapStopPin, PlannerPoint, PlannerState, VehicleLayer } from "./contracts";
import type { getCopy } from "./copy";
import {
  createPlannerMap, plannerLineLayerIds, plannerPointLayerId, type PlannerMapActions,
} from "./planner-map";
import { drawStopPin } from "./stop-pin";
import { drawVehicleBadge, systemTextScale, vehicleBadgeStyle, type VehicleBadgeStyle } from "./vehicle-badge";
import { maxPulseMarkers, pulseFrame, pulsePaint, pulseTickMillis } from "./vehicle-pulse";

// MapLibre's sibling-file lookup cannot discover an asset renamed by Vite.
setWorkerUrl(new URL(mapWorkerUrl, import.meta.url).href);

const routeSourceId = "transit-route-lines";
const zoomStepDurationMs = 250;
const zoomStepWindowMs = zoomStepDurationMs + 150;
const userAccuracySourceId = "transit-user-accuracy";
const userLocationSourceId = "transit-user-location";
const vehicleSourceId = "transit-vehicles";
const vehicleLayerId = "transit-vehicles";
const attentionLayerId = "transit-vehicle-attention";
const flippedSuffix = "-flipped";
const neutralSuffix = "-neutral";
const overflowBadgeId = "transit-vehicle-badge-overflow";
const stopStyle = RouteStopStyle.getInstance();
const stopSourceId = "transit-stops";
const selectedStopSourceId = "transit-selected-stop";
const routeDotLayerId = "transit-route-stop-dots";
const stopLayerId = "transit-stop-pins";
const clusterLayerId = "transit-stop-clusters";
const selectedStopLayerId = "transit-selected-stop-pin";
const maxStopMarkers = 1_000;
const maxVehicleMarkers = 2_000;
const maxBadgeImages = 256;
const staleVehicleOpacity = 0.62;
// Badge artwork points east; MapLibre's icon-rotate is clockwise from north.
const eastwardArtworkBearing = 90;
const minVehicleTarget = 48;
// Fleet and planner halos share one clock, so every highlighted bus pulses in the same rhythm.
const pulseLayerIds = [attentionLayerId];

const localStyle: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#dce8e4" } }],
};

// Bottom to top, as in the native adapters: the selected stop and the user dot stay above vehicles.
const layerOrder = [
  "transit-route-lines-base", "transit-route-lines-emphasized", ...plannerLineLayerIds,
  "transit-user-accuracy-fill", "transit-user-accuracy-line",
  clusterLayerId, routeDotLayerId, stopLayerId, attentionLayerId, vehicleLayerId, selectedStopLayerId,
  "transit-user-location", plannerPointLayerId,
];

interface MapActions extends PlannerMapActions {
  zoomGesture(pinch: boolean): void;
  tapStop(stopId: string, revision: string): void;
  updateViewport(latitude: number, longitude: number, radiusMeters: number, zoom: number): void;
  selectVehicle(vehicleId: string, revision: string): void;
  setUnavailable(unavailable: boolean): void;
  setMapPointReady(ready: boolean): void;
}

export interface TransitMap {
  update(state: MapState): void;
  updateVehicles(layer: VehicleLayer): void;
  updatePlanner(state: PlannerState): void;
  pointAt(position: { x: number; y: number }): PlannerPoint | undefined;
  retry(): void;
  resize(): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

const mapStylePath = "/v1/map/style.json";

function mapAssetRequest(rawUrl: string) {
  const url = new URL(rawUrl, window.location.origin);
  const isStyle = url.pathname === mapStylePath && /^(|\?lang=(ka|ru|en|th))$/.test(url.search);
  const isAsset = !url.search && (
    /^\/v1\/map\/vector\/\d+\/\d+\/\d+\.pbf$/.test(url.pathname) ||
    /^\/v1\/map\/fonts\/Noto%20Sans%20Regular\/\d+-\d+\.pbf$/.test(url.pathname)
  );
  if (isStyle || isAsset) {
    return { url: new URL(url.pathname + url.search, window.location.origin).href };
  }
  throw new Error("Unsupported map asset");
}

function normalizedBearing(degrees: number) {
  return ((degrees % 360) + 360) % 360;
}

function vehicleBadgeImage(cameraBearing: number): ExpressionSpecification {
  const screenRotation: ExpressionSpecification = ["%", ["+", ["get", "rotation"], 360 - normalizedBearing(cameraBearing)], 360];
  return ["case", ["==", ["get", "rotation"], null], ["get", "image"],
    ["all", [">", screenRotation, 90], ["<", screenRotation, 270]],
    ["concat", ["get", "image"], flippedSuffix], ["get", "image"]];
}

function vehicleBadgeRotation(cameraBearing: number): ExpressionSpecification {
  // Vehicles without a known heading keep their neutral badge level with the screen.
  return ["coalesce", ["get", "rotation"], cameraBearing];
}

function vehicleData(layer: VehicleLayer, imageIds: Map<string, string>) {
  const vehicles = layer.vehicles
    .filter((vehicle) => Number.isFinite(vehicle.latitude) && Number.isFinite(vehicle.longitude))
    .slice(0, maxVehicleMarkers);
  // A deterministic bounded subset, as on mobile, keeps the pulse cost independent of fleet size.
  const attention = new Set(vehicles.filter((vehicle) => vehicle.id && vehicle.routeId).map((vehicle) => vehicle.id)
    .sort().slice(0, maxPulseMarkers));
  return {
    type: "FeatureCollection" as const,
    attentionCount: attention.size,
    features: vehicles.map((vehicle) => {
      const style = vehicleBadgeStyle(vehicle);
      return {
        type: "Feature" as const,
        properties: {
          id: vehicle.id,
          revision: layer.revision,
          image: (imageIds.get(style.key) ?? overflowBadgeId) + (vehicle.bearing == null ? neutralSuffix : ""),
          color: style.color,
          attention: attention.has(vehicle.id),
          rotation: vehicle.bearing == null ? null : normalizedBearing(vehicle.bearing - eastwardArtworkBearing),
          opacity: vehicle.stale ? staleVehicleOpacity : 1,
        },
        geometry: { type: "Point" as const, coordinates: [vehicle.longitude, vehicle.latitude] },
      };
    }),
  };
}

function userAccuracyData(location: MapState["userLocation"]) {
  const ring = location?.accuracyRing ?? [];
  return {
    type: "FeatureCollection" as const,
    features: ring.length < 4 ? [] : [{
      type: "Feature" as const,
      properties: {},
      geometry: { type: "Polygon" as const, coordinates: [ring.map(({ longitude, latitude }) => [longitude, latitude])] },
    }],
  };
}

function userLocationData(location: MapState["userLocation"]) {
  return {
    type: "FeatureCollection" as const,
    features: !location?.showDot ? [] : [{
      type: "Feature" as const,
      properties: {},
      geometry: { type: "Point" as const, coordinates: [location.longitude, location.latitude] },
    }],
  };
}

function userLocationKey(location: MapState["userLocation"]) {
  return location ? `${location.latitude},${location.longitude},${location.accuracyMeters},${location.showDot}` : "none";
}

function stopFeature(id: string, revision: string, longitude: number, latitude: number, properties: object) {
  return {
    type: "Feature" as const,
    properties: { id, revision, ...properties },
    geometry: { type: "Point" as const, coordinates: [longitude, latitude] },
  };
}

function isMapCoordinate(latitude: number, longitude: number) {
  return Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
}

const stopOrder = new WeakMap<MapStopLayer, { ordinary: MapStopPin[]; selected: MapStopPin[] }>();

// Draw order, bottom to top. Route-highlighted stops survive the renderer cap first, exactly like the native adapters.
function stopDrawOrder(layer: MapStopLayer) {
  let order = stopOrder.get(layer);
  if (!order) {
    const valid = layer.stops.filter((stop) => stop.id && isMapCoordinate(stop.latitude, stop.longitude));
    const byId = (a: MapStopPin, b: MapStopPin) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    order = {
      ordinary: valid.filter((stop) => !stop.selected)
        .sort((a, b) => Number(b.highlighted) - Number(a.highlighted) || byId(a, b)).slice(0, maxStopMarkers),
      selected: valid.filter((stop) => stop.selected).sort(byId).slice(0, 1),
    };
    stopOrder.set(layer, order);
  }
  return order;
}

function stopHitOrder(layer: MapStopLayer) {
  const { ordinary, selected } = stopDrawOrder(layer);
  return { ordinary: [...ordinary].reverse(), selected };
}

function stopData(layer: MapStopLayer | null | undefined) {
  const order = layer ? stopDrawOrder(layer) : { ordinary: [], selected: [] };
  const pin = (stop: MapStopPin) => stopFeature(stop.id, layer!.revision, stop.longitude, stop.latitude,
    { kind: "stop", image: stop.pin.imageId, scale: stop.scale, label: stop.label });
  const ordinary = order.ordinary.map(pin);
  const dots = [...order.ordinary, ...order.selected].flatMap(({ id, routeDot }) => routeDot
    ? [stopFeature(id, layer!.revision, routeDot.longitude, routeDot.latitude, { kind: "routeDot", color: routeDot.color })]
    : []);
  const clusters = (layer?.clusters ?? [])
    .filter((cluster) => cluster.id && cluster.count > 1 && isMapCoordinate(cluster.latitude, cluster.longitude))
    .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, maxStopMarkers)
    .map((cluster) => stopFeature(cluster.id, layer!.revision, cluster.longitude, cluster.latitude,
      { kind: "cluster", label: cluster.label }));
  const selected = order.selected.map(pin);
  return {
    ordinary: { type: "FeatureCollection" as const, features: [...ordinary, ...clusters, ...dots] },
    selected: { type: "FeatureCollection" as const, features: selected },
  };
}

function routeLineData(lines: MapState["routePolylines"]) {
  return {
    type: "FeatureCollection" as const,
    features: lines.map(({ points, color, strokeWidth, opacity, isEmphasized }) => ({
      type: "Feature" as const,
      properties: { color, strokeWidth, opacity, isEmphasized },
      geometry: {
        type: "LineString" as const,
        coordinates: points.map(({ longitude, latitude }) => [longitude, latitude]),
      },
    })),
  };
}

export function createTransitMap(
  container: HTMLElement, initial: MapState, actions: MapActions, copy: ReturnType<typeof getCopy>,
): TransitMap {
  const { camera, styleUrl } = initial;
  if (!camera) throw new Error("Map camera is missing");
  const map = new MapLibreMap({
    container,
    style: styleUrl ? mapAssetRequest(styleUrl).url : localStyle,
    center: [camera.longitude, camera.latitude],
    zoom: camera.zoom,
    maxZoom: 20,
    attributionControl: { compact: false },
    locale: { "NavigationControl.ResetBearing": copy.resetBearing },
    fadeDuration: 0, // Keep live vehicle symbols visible during placement updates.
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    renderWorldCopies: false,
    transformRequest: mapAssetRequest,
  });
  map.addControl(new NavigationControl({ showZoom: false }), "top-right");
  map.keyboard.disableRotation();
  let cameraRevision = camera.revision;
  let zoomTotal = initial.zoomStep?.totalDelta ?? 0;
  // Taps during our own ease build on its target; interrupting it reports an interim zoom.
  let pendingZoom: { zoom: number; at: number } | undefined;
  let activeStyleUrl = styleUrl ?? null;
  let remoteStyleLoading = Boolean(styleUrl);
  let usingFallbackStyle = false;
  let styleReady = false;
  let latestState = initial;
  let renderedRouteRevision: string | undefined;
  let renderedUserLocation: string | undefined;
  let vehicles: VehicleLayer | undefined;
  let plannerOpen = false;
  let renderedVehicleRevision: string | undefined;
  let renderedBadgeRevision: string | undefined;
  const badgeImageIds = new Map<string, string>();
  let nextBadgeImage = 0;
  let textScale = systemTextScale();
  let mapVisible = true;
  let attentionCount = 0;
  let attentionTimer: ReturnType<typeof setTimeout> | undefined;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let renderedStops: MapStopLayer | null | undefined;
  const stopImageIds = new Set<string>();

  function addLayerInOrder(layer: AddLayerObject) {
    const index = layerOrder.indexOf(layer.id);
    map.addLayer(layer, layerOrder.slice(index + 1).find((id) => map.getLayer(id)));
  }

  function renderRouteLines() {
    const revision = plannerOpen ? "hidden" : latestState.routePolylineRevision;
    if (!styleReady || renderedRouteRevision === revision) return;
    const data = routeLineData(plannerOpen ? [] : latestState.routePolylines);
    const source = map.getSource<GeoJSONSource>(routeSourceId);
    if (source) {
      source.setData(data);
    } else {
      map.addSource(routeSourceId, { type: "geojson", data });
      for (const emphasized of [false, true]) {
        addLayerInOrder({
          id: emphasized ? "transit-route-lines-emphasized" : "transit-route-lines-base",
          type: "line",
          source: routeSourceId,
          filter: ["==", ["get", "isEmphasized"], emphasized],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": ["to-color", ["get", "color"]],
            "line-width": ["number", ["get", "strokeWidth"]],
            "line-opacity": ["number", ["get", "opacity"]],
          },
        });
      }
    }
    renderedRouteRevision = revision;
  }

  function renderUserLocation() {
    const key = userLocationKey(latestState.userLocation);
    if (!styleReady || renderedUserLocation === key) return;
    const accuracy = userAccuracyData(latestState.userLocation);
    const dot = userLocationData(latestState.userLocation);
    const accuracySource = map.getSource<GeoJSONSource>(userAccuracySourceId);
    if (accuracySource) {
      accuracySource.setData(accuracy);
      map.getSource<GeoJSONSource>(userLocationSourceId)?.setData(dot);
    } else {
      // Same palette as the native adapters' accuracy area and location dot.
      map.addSource(userAccuracySourceId, { type: "geojson", data: accuracy });
      map.addSource(userLocationSourceId, { type: "geojson", data: dot });
      addLayerInOrder({ id: "transit-user-accuracy-fill", type: "fill", source: userAccuracySourceId,
        paint: { "fill-color": "#1976d2", "fill-opacity": 0.18 } });
      addLayerInOrder({ id: "transit-user-accuracy-line", type: "line", source: userAccuracySourceId,
        paint: { "line-color": "#0d47a1", "line-opacity": 0.75, "line-width": 2 } });
      addLayerInOrder({ id: "transit-user-location", type: "circle", source: userLocationSourceId,
        paint: { "circle-color": "#1565c0", "circle-radius": 7, "circle-stroke-color": "#ffffff", "circle-stroke-width": 3 } });
    }
    renderedUserLocation = key;
  }

  function syncStopImages(layer: MapStopLayer | null | undefined) {
    const pixelRatio = window.devicePixelRatio || 1;
    const wanted = new Map<string, () => ImageData>();
    for (const stop of layer?.stops ?? []) {
      if (!wanted.has(stop.pin.imageId)) wanted.set(stop.pin.imageId, () => drawStopPin(stop.pin, pixelRatio));
    }
    for (const id of stopImageIds) {
      if (wanted.has(id)) continue;
      if (map.hasImage(id)) map.removeImage(id);
      stopImageIds.delete(id);
    }
    for (const [id, draw] of wanted) {
      if (stopImageIds.has(id)) continue;
      map.addImage(id, draw(), { pixelRatio });
      stopImageIds.add(id);
    }
  }

  function pinLayer(id: string, source: string): AddLayerObject {
    return {
      id,
      type: "symbol",
      source,
      minzoom: stopStyle.pinMinZoom,
      filter: ["==", ["get", "kind"], "stop"],
      layout: {
        "icon-image": ["get", "image"],
        "icon-size": ["number", ["get", "scale"]],
        "icon-anchor": "bottom",
        "icon-padding": 0,
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        // stopAt() walks the source order; the default viewport-Y order would put a different pin on top.
        "symbol-z-order": "source",
      },
    };
  }

  // The layer object only changes identity when the bridge re-projects stop content.
  function renderStops() {
    const layer = latestState.stopLayer;
    if (!styleReady || renderedStops === layer) return;
    syncStopImages(layer);
    const { ordinary, selected } = stopData(layer);
    const source = map.getSource<GeoJSONSource>(stopSourceId);
    if (source) {
      source.setData(ordinary);
      map.getSource<GeoJSONSource>(selectedStopSourceId)?.setData(selected);
    } else {
      map.addSource(stopSourceId, { type: "geojson", data: ordinary });
      map.addSource(selectedStopSourceId, { type: "geojson", data: selected });
      addLayerInOrder({
        id: clusterLayerId, type: "circle", source: stopSourceId, filter: ["==", ["get", "kind"], "cluster"],
        paint: { "circle-color": "#264653", "circle-radius": 12, "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 },
      });
      addLayerInOrder({
        id: routeDotLayerId, type: "circle", source: stopSourceId, maxzoom: stopStyle.pinMinZoom,
        filter: ["==", ["get", "kind"], "routeDot"],
        paint: { "circle-color": "#ffffff", "circle-radius": stopStyle.dotRadius,
          "circle-stroke-color": ["get", "color"], "circle-stroke-width": stopStyle.dotStrokeWidth },
      });
      addLayerInOrder(pinLayer(stopLayerId, stopSourceId));
      addLayerInOrder(pinLayer(selectedStopLayerId, selectedStopSourceId));
    }
    renderedStops = layer;
  }

  function addBadgeImages(id: string, style: VehicleBadgeStyle) {
    const pixelRatio = window.devicePixelRatio || 1;
    for (const suffix of ["", flippedSuffix, neutralSuffix]) {
      const image = drawVehicleBadge(style, pixelRatio, textScale, suffix === flippedSuffix, suffix !== neutralSuffix);
      // Badges are drawn at the native adapters' size and shown at the same 1/1.5 scale.
      map.addImage(id + suffix, image, { pixelRatio: pixelRatio * 1.5 });
    }
  }

  function syncBadgeImages(layer: VehicleLayer) {
    const styles = new Map<string, VehicleBadgeStyle>();
    for (const vehicle of layer.vehicles) {
      const style = vehicleBadgeStyle(vehicle);
      if (!styles.has(style.key) && styles.size < maxBadgeImages) styles.set(style.key, style);
    }
    for (const [key, id] of badgeImageIds) {
      if (styles.has(key)) continue;
      map.removeImage(id);
      map.removeImage(id + flippedSuffix);
      map.removeImage(id + neutralSuffix);
      badgeImageIds.delete(key);
    }
    for (const [key, style] of styles) {
      if (badgeImageIds.has(key)) continue;
      const id = `transit-vehicle-badge-${++nextBadgeImage}`;
      addBadgeImages(id, style);
      badgeImageIds.set(key, id);
    }
    if (!map.hasImage(overflowBadgeId)) {
      addBadgeImages(overflowBadgeId, vehicleBadgeStyle({ label: "?", color: "#455a64", textColor: "#ffffff", stale: false }));
    }
  }

  function renderVehicles() {
    const visibleVehicles = vehicles;
    if (!styleReady || !visibleVehicles || renderedVehicleRevision === visibleVehicles.revision) return;
    if (renderedBadgeRevision !== visibleVehicles.badgeRevision) {
      syncBadgeImages(visibleVehicles);
      renderedBadgeRevision = visibleVehicles.badgeRevision;
    }
    const { attentionCount: nextAttentionCount, ...data } = vehicleData(visibleVehicles, badgeImageIds);
    const source = map.getSource<GeoJSONSource>(vehicleSourceId);
    if (source) {
      source.setData(data);
    } else {
      map.addSource(vehicleSourceId, { type: "geojson", data });
      // The route-coloured pulse stays below the badge and is never hit-tested.
      addLayerInOrder({
        id: attentionLayerId,
        type: "circle",
        source: vehicleSourceId,
        filter: ["==", ["get", "attention"], true],
        paint: pulsePaint(),
      });
      addLayerInOrder({
        id: vehicleLayerId,
        type: "symbol",
        source: vehicleSourceId,
        layout: {
          "icon-image": vehicleBadgeImage(map.getBearing()),
          "icon-rotate": vehicleBadgeRotation(map.getBearing()),
          "icon-rotation-alignment": "map",
          "icon-allow-overlap": true,
          "icon-ignore-placement": true,
        },
        paint: { "icon-opacity": ["get", "opacity"] },
      });
    }
    renderedVehicleRevision = visibleVehicles.revision;
    if (attentionCount !== nextAttentionCount) {
      attentionCount = nextAttentionCount;
      refreshAttention();
    }
  }

  function shouldAnimateAttention() {
    return styleReady && mapVisible && attentionCount > 0 && !reducedMotion.matches;
  }

  function renderAttentionFrame(now?: number) {
    if (!styleReady) return;
    const { radius, opacity } = pulseFrame(now);
    for (const id of pulseLayerIds) {
      if (!map.getLayer(id)) continue;
      map.setPaintProperty(id, "circle-radius", radius);
      map.setPaintProperty(id, "circle-opacity", opacity);
    }
  }

  function attentionTick() {
    attentionTimer = undefined;
    refreshAttention();
  }

  function refreshAttention() {
    if (!shouldAnimateAttention()) {
      clearTimeout(attentionTimer);
      attentionTimer = undefined;
      renderAttentionFrame();
      return;
    }
    renderAttentionFrame(performance.now());
    attentionTimer ??= setTimeout(attentionTick, pulseTickMillis);
  }
  reducedMotion.addEventListener("change", refreshAttention);
  const planner = createPlannerMap(map, addLayerInOrder, actions, copy, reducedMotion);

  // Layout changes reprocess symbols. Flip route numbers once the gesture settles.
  map.on("rotateend", () => {
    if (map.getLayer(vehicleLayerId)) {
      const bearing = map.getBearing();
      map.setLayoutProperty(vehicleLayerId, "icon-image", vehicleBadgeImage(bearing));
      map.setLayoutProperty(vehicleLayerId, "icon-rotate", vehicleBadgeRotation(bearing));
    }
  });

  map.on("style.load", () => {
    remoteStyleLoading = false;
    styleReady = true;
    renderedRouteRevision = undefined;
    renderedUserLocation = undefined;
    renderedVehicleRevision = undefined;
    renderedBadgeRevision = undefined;
    renderedStops = undefined;
    // A replaced style drops every image registered on the previous one.
    badgeImageIds.clear();
    stopImageIds.clear();
    // First, so a failure in another layer cannot leave a planned route undrawn.
    planner.styleLoaded();
    renderRouteLines();
    renderUserLocation();
    renderStops();
    attentionCount = 0;
    renderVehicles();
    actions.setMapPointReady(!map.isMoving());
  });

  // Like the native adapters only the drawn pin is a target and the selected one wins; clusters are not tappable.
  // Hit-testing the current layer avoids MapLibre's collision index, which lags source updates by a fade.
  function stopAt(event: MapMouseEvent) {
    const layer = renderedStops;
    if (!layer) return undefined;
    const { x, y } = event.point;
    const compact = map.getZoom() < stopStyle.pinMinZoom;
    const { ordinary, selected } = stopHitOrder(layer);
    for (const stop of [...selected, ...ordinary]) {
      if (compact) {
        if (!stop.routeDot) continue;
        const center = map.project([stop.routeDot.longitude, stop.routeDot.latitude]);
        if (Math.hypot(x - center.x, y - center.y) <= stopStyle.dotRadius + stopStyle.dotStrokeWidth) {
          return { id: stop.id, revision: layer.revision };
        }
        continue;
      }
      const anchor = map.project([stop.longitude, stop.latitude]);
      const halfWidth = stop.pin.width * stop.scale / 2;
      if (Math.abs(x - anchor.x) <= halfWidth && y <= anchor.y && y >= anchor.y - stop.pin.height * stop.scale) {
        return { id: stop.id, revision: layer.revision };
      }
    }
    return undefined;
  }

  // Badges are about 39×24 px, so taps are matched within a 48×48 target like the Android adapter.
  function vehicleAt(event: MapMouseEvent) {
    if (plannerOpen || !map.getLayer(vehicleLayerId)) return undefined;
    const { x, y } = event.point;
    const half = minVehicleTarget / 2;
    let nearest: { id: string; revision: string; distance: number } | undefined;
    for (const feature of map.queryRenderedFeatures([[x - half, y - half], [x + half, y + half]], { layers: [vehicleLayerId] })) {
      const { id, revision } = feature.properties;
      if (typeof id !== "string" || revision == null || feature.geometry.type !== "Point") continue;
      const [longitude, latitude] = feature.geometry.coordinates;
      const point = map.project([longitude, latitude]);
      const distance = Math.hypot(point.x - x, point.y - y);
      if (!nearest || distance < nearest.distance) nearest = { id, revision: String(revision), distance };
    }
    return nearest;
  }
  map.on("click", (event) => {
    if (planner.consumeClick()) return;
    const stop = stopAt(event);
    if (stop) {
      actions.tapStop(stop.id, stop.revision);
      return;
    }
    const vehicle = vehicleAt(event);
    if (vehicle) actions.selectVehicle(vehicle.id, vehicle.revision);
  });
  map.on("mousemove", (event) => {
    map.getCanvas().style.cursor = stopAt(event) || vehicleAt(event) ? "pointer" : "";
  });
  map.on("error", (event) => {
    const sourceId = "sourceId" in event ? event.sourceId : undefined;
    const vectorAsset = (typeof sourceId === "string" && sourceId.startsWith("gt-vector-")) ||
      (event.error instanceof Error && event.error.message.includes("/v1/map/fonts/"));
    if (activeStyleUrl && (remoteStyleLoading || vectorAsset)) {
      usingFallbackStyle = true;
      loadStyle(null);
    } else {
      console.error(event.error);
    }
  });

  function loadStyle(url: string | null) {
    activeStyleUrl = url;
    remoteStyleLoading = Boolean(url);
    styleReady = false;
    actions.setMapPointReady(false);
    planner.styleLost();
    map.setStyle(url ? mapAssetRequest(url).url : localStyle, { diff: false });
  }

  function retry() {
    if (!usingFallbackStyle || !latestState.styleUrl) return;
    usingFallbackStyle = false;
    loadStyle(latestState.styleUrl);
  }
  map.on("webglcontextlost", () => {
    styleReady = false;
    actions.setMapPointReady(false);
    planner.styleLost();
    actions.setUnavailable(true);
  });
  map.on("webglcontextrestored", () => actions.setUnavailable(false));
  // Report programmatic camera moves as well as gestures so the ViewModel tracks the visible viewport.
  let singleFingerTap = false;
  map.on("touchstart", ({ originalEvent }) => {
    singleFingerTap = originalEvent.touches.length === 1;
  });
  map.on("zoomstart", ({ originalEvent }) => {
    if (typeof TouchEvent === "undefined" || !(originalEvent instanceof TouchEvent)) return;
    if (originalEvent.type === "touchmove" && originalEvent.touches.length >= 2) {
      actions.zoomGesture(true);
    } else if (originalEvent.type === "touchend" && singleFingerTap) {
      actions.zoomGesture(false);
    }
  });
  map.on("movestart", (event) => {
    actions.setMapPointReady(false);
    if (event.originalEvent) pendingZoom = undefined;
  });
  map.on("moveend", () => {
    actions.setMapPointReady(styleReady && !map.isMoving());
    const center = map.getCenter();
    const bounds = map.getBounds();
    const radius = Math.ceil(Math.max(
      center.distanceTo(bounds.getNorthEast()),
      center.distanceTo(bounds.getSouthWest()),
    ));
    actions.updateViewport(center.lat, center.wrap().lng, radius, map.getZoom());
  });

  function update(state: MapState) {
    const styleChanged = state.styleUrl !== latestState.styleUrl;
    latestState = state;
    if (styleChanged) {
      usingFallbackStyle = false;
      loadStyle(state.styleUrl ?? null);
    }
    renderRouteLines();
    renderUserLocation();
    if (state.camera && state.camera.revision !== cameraRevision) {
      cameraRevision = state.camera.revision;
      pendingZoom = undefined;
      const target = { center: [state.camera.longitude, state.camera.latitude] as [number, number], zoom: state.camera.zoom };
      if (state.camera.animated && !reducedMotion.matches) map.easeTo(target);
      else map.jumpTo(target);
    }
    const nextZoomTotal = state.zoomStep?.totalDelta ?? 0;
    if (nextZoomTotal !== zoomTotal) {
      const delta = nextZoomTotal - zoomTotal;
      zoomTotal = nextZoomTotal;
      const now = performance.now();
      const base = pendingZoom && now - pendingZoom.at < zoomStepWindowMs ? pendingZoom.zoom : map.getZoom();
      const zoom = Math.min(Math.max(base + delta, map.getMinZoom()), map.getMaxZoom());
      pendingZoom = { zoom, at: now };
      map.easeTo({ zoom, duration: reducedMotion.matches ? 0 : zoomStepDurationMs });
    }
    renderStops();
  }

  update(initial);
  // Badges are rasterised for one devicePixelRatio; zooming or moving to another screen blurs them.
  let pixelRatioQuery: MediaQueryList | undefined;
  function watchPixelRatio() {
    pixelRatioQuery?.removeEventListener("change", onPixelRatioChange);
    pixelRatioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    pixelRatioQuery.addEventListener("change", onPixelRatioChange);
  }
  function onPixelRatioChange() {
    watchPixelRatio();
    rebuildBadges();
    if (!styleReady) return;
    for (const id of stopImageIds) if (map.hasImage(id)) map.removeImage(id);
    stopImageIds.clear();
    renderedStops = undefined;
    renderStops();
  }
  // There is no event for a changed font size setting, so it is re-read whenever the user may be back from it.
  function onTextScaleCheck() {
    const scale = systemTextScale();
    if (scale === textScale) return;
    textScale = scale;
    rebuildBadges();
  }
  function rebuildBadges() {
    if (!styleReady) return;
    for (const id of [...badgeImageIds.values(), overflowBadgeId]) {
      for (const imageId of [id, id + flippedSuffix, id + neutralSuffix]) if (map.hasImage(imageId)) map.removeImage(imageId);
    }
    badgeImageIds.clear();
    renderedBadgeRevision = undefined;
    renderedVehicleRevision = undefined;
    renderVehicles();
  }
  watchPixelRatio();

  function updateVehicles(layer: VehicleLayer) {
    vehicles = layer;
    renderVehicles();
  }

  function setVisible(visible: boolean) {
    if (visible === mapVisible) return;
    mapVisible = visible;
    if (visible) onTextScaleCheck();
    refreshAttention();
  }

  function resize() {
    map.resize();
    onTextScaleCheck();
  }

  function pointAt(position: { x: number; y: number }): PlannerPoint | undefined {
    if (!styleReady || map.isMoving()) return;
    const bounds = map.getCanvas().getBoundingClientRect();
    const x = position.x - bounds.left;
    const y = position.y - bounds.top;
    if (x <= 0 || x >= bounds.width || y <= 0 || y >= bounds.height) return;
    const point = map.unproject([x, y]).wrap();
    return { latitude: point.lat, longitude: point.lng };
  }

  function dispose() {
    pixelRatioQuery?.removeEventListener("change", onPixelRatioChange);
    reducedMotion.removeEventListener("change", refreshAttention);
    clearTimeout(attentionTimer);
    attentionTimer = undefined;
    planner.dispose();
    map.remove();
  }

  function updatePlanner(state: PlannerState) {
    const modeChanged = plannerOpen !== state.open;
    plannerOpen = state.open;
    planner.update(state);
    if (modeChanged) renderRouteLines();
  }

  return { update, updateVehicles, updatePlanner, pointAt, retry, resize, setVisible, dispose };
}
