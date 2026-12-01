import CoreLocation
import MapLibre
import QuartzCore
import Shared
import UIKit

/**
 * The Swift-owned end of the typed MapRenderState bridge. MapLibre/UIKit/CoreLocation stay here;
 * the bundled source-free style is the fallback and the configured remote style is always BFF-owned.
 */
enum MapLibreMapViewBridge {
    static func makeView(
        onViewportSettled: @escaping (MapViewport) -> KotlinUnit,
        onMapEvent: @escaping (MapPlatformEvent) -> KotlinUnit
    ) -> UIView {
        guard let styleURL = Bundle.main.url(forResource: "MapLibrePrototypeStyle", withExtension: "json") else {
            return LocalMapUnavailableView()
        }
        return LocalMapLibreView(
            styleURL: styleURL,
            onViewportSettled: onViewportSettled,
            onMapEvent: onMapEvent
        )
    }

    static func update(view: UIView, renderState: MapRenderState) {
        (view as? LocalMapLibreView)?.update(renderState: renderState)
    }

    static func release(view: UIView) {
        (view as? LocalMapLibreView)?.releaseResources()
    }
}

private final class LocalMapLibreView: UIView, MLNMapViewDelegate {
    private let mapView: MLNMapView
    private var pendingRenderState: MapRenderState?
    private var lastPointRequestId: Int64?
    private var layersInstalled = false
    private var requestedBffStyleURL: URL?
    private var usesRemoteStyle = false
    private var mapCoverage: MapBounds?
    private var coverageViewportSize: CGSize = .zero
    private var lastAppliedCameraRevision: Int64?
    private lazy var defaultScreenBounds = mapView.maximumScreenBounds
    private lazy var defaultMinimumZoom = mapView.minimumZoomLevel
    private var lastAppliedCamera: AppliedCamera?
    private let zoomSteps = MapZoomStepTracker(
        minZoom: LocalMapLibreView.minimumZoom,
        maxZoom: LocalMapLibreView.maximumZoom
    )
    private var stopPinImageNames: Set<String> = []
    private var lastStops: [StopRenderInput]?
    private var lastStopSourceRevision: Int64?
    private var lastPolylineSourceRevision: Int64?
    private var lastUserLocation: UserLocationRenderInput?
    private var lastVehicleSourceRevision: Int64?
    private var lastVehicleBadgeRevision: Int64?
    private var lastAttentionVehicleSourceRevision: Int64?
    private var badgeImageNames: [VehicleBadgeStyle: String] = [:]
    private var nextBadgeImageIndex = 0
    private var hasAttentionMarkers = false
    private var isInWindow = false
    private var isApplicationActive = UIApplication.shared.applicationState == .active
    private var isReduceMotionEnabled = UIAccessibility.isReduceMotionEnabled
    private var attentionDisplayLink: CADisplayLink?
    private var lifecycleObservers: [NSObjectProtocol] = []
    private var released = false
    private let journeyLayers = MapLibreJourneyLayers()
    private let onViewportSettled: (MapViewport) -> KotlinUnit
    private let onMapEvent: (MapPlatformEvent) -> KotlinUnit

    init(
        styleURL: URL,
        onViewportSettled: @escaping (MapViewport) -> KotlinUnit,
        onMapEvent: @escaping (MapPlatformEvent) -> KotlinUnit
    ) {
        mapView = MLNMapView(frame: .zero, styleURL: styleURL)
        self.onViewportSettled = onViewportSettled
        self.onMapEvent = onMapEvent
        super.init(frame: .zero)

        // Public OSM policy forbids speculative tile requests outside the current viewport.
        mapView.prefetchesTiles = false
        mapView.delegate = self
        mapView.showsCompassView = false
        mapView.showsUserLocation = false
        mapView.shouldRequestAuthorizationToUseLocationServices = false
        mapView.disableLocationManager()
        // Keep the legal attribution control beside the MapLibre wordmark, matching Android.
        mapView.attributionButtonPosition = .bottomLeft
        mapView.attributionButtonMargins = CGPoint(x: 100, y: 8)
        // Compose supplies localized textual state and attribution. Avoid a hard-coded native claim.
        mapView.isAccessibilityElement = false
        mapView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(mapView)
        let tapRecognizer = UITapGestureRecognizer(target: self, action: #selector(handleMapTap(_:)))
        tapRecognizer.cancelsTouchesInView = false
        // A double-tap zoom must not drop a route pin on its first tap.
        mapView.gestureRecognizers?
            .compactMap { $0 as? UITapGestureRecognizer }
            .filter { $0.numberOfTapsRequired == 2 }
            .forEach { tapRecognizer.require(toFail: $0) }
        mapView.addGestureRecognizer(tapRecognizer)
        let longPressRecognizer = UILongPressGestureRecognizer(target: self, action: #selector(handleMapLongPress(_:)))
        longPressRecognizer.minimumPressDuration = 0.5
        mapView.addGestureRecognizer(longPressRecognizer)
        installAttentionLifecycleObservers()
    }

    required init?(coder: NSCoder) {
        nil
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        mapView.frame = bounds
        updateCoverageViewport()
        if let command = pendingRenderState?.camera {
            applyViewportInsets(command.viewportInsets)
            if layersInstalled && command.routeBounds != nil { applyCameraIfNeeded(command) }
        }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        isInWindow = window != nil
        refreshAttentionAnimation()
    }

    deinit {
        releaseResources()
    }

    func update(renderState: MapRenderState) {
        guard !released else { return }
        pendingRenderState = renderState
        applyCoverageBounds(renderState.cameraBounds)
        updateBaseStyle(renderState.bffStyleUrl)
        if let style = mapView.style {
            installSourcesAndLayersIfNeeded(style: style)
            render(renderState, style: style)
        }
        applyZoomStep(renderState.zoomStep)
        if let request = renderState.pointRequest { resolvePointRequest(request) }
    }

    private func resolvePointRequest(_ request: MapPointRequest) {
        guard lastPointRequestId != request.id else { return }
        lastPointRequestId = request.id
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.released, self.pendingRenderState?.pointRequest?.id == request.id else { return }
            var point: GeoPoint?
            if !self.mapView.bounds.isEmpty, (0...1).contains(request.xFraction), (0...1).contains(request.yFraction) {
                let screenPoint = CGPoint(
                    x: self.mapView.bounds.width * request.xFraction,
                    y: self.mapView.bounds.height * request.yFraction
                )
                let coordinate = self.mapView.convert(screenPoint, toCoordinateFrom: self.mapView)
                if CLLocationCoordinate2DIsValid(coordinate) {
                    point = GeoPoint(latitude: coordinate.latitude, longitude: coordinate.longitude)
                }
            }
            _ = self.onMapEvent(MapPlatformEventMapPointResolved(requestId: request.id, point: point))
        }
    }

    /** After render(): a camera command applied later would overwrite the zoom, so taps wait for the first one. */
    private func applyZoomStep(_ step: MapZoomStep?) {
        let readyZoom = lastAppliedCameraRevision == nil ? Double.nan : mapView.zoomLevel
        if let target = zoomSteps.targetZoom(step: step, currentZoom: readyZoom) {
            mapView.setZoomLevel(target.doubleValue, animated: mapCoverage == nil)
            if mapCoverage != nil { zoomSteps.cameraMovedElsewhere() }
        }
    }

    private func updateBaseStyle(_ rawURL: String?) {
        guard let rawURL, let styleURL = URL(string: rawURL), isBffStyleURL(styleURL) else { return }
        guard requestedBffStyleURL != styleURL else { return }
        requestedBffStyleURL = styleURL
        // The common layer derives this exact URL from BffEndpointConfiguration. It is never a
        // tile-provider URL; MapLibre resolves tiles solely from the BFF-generated style.
        usesRemoteStyle = true
        mapView.styleURL = styleURL
    }

    private func isBffStyleURL(_ url: URL) -> Bool {
        guard url.user == nil, url.password == nil, url.fragment == nil,
              url.path == "/v1/map/style.json",
              url.query.map({ ["lang=ka", "lang=ru", "lang=en", "lang=th"].contains($0) }) ?? true else { return false }
        if url.scheme == "https" { return url.host != nil }
#if SANDBOX
        return url.scheme == "http" && url.host.map(isPrivateSandboxHost) == true
#else
        return false
#endif
    }

#if SANDBOX
    private func isPrivateSandboxHost(_ host: String) -> Bool {
        let normalized = host.lowercased()
        if ["localhost", "::1"].contains(normalized) || normalized.hasSuffix(".local") {
            return true
        }
        if normalized.contains(":") && (
            normalized.hasPrefix("fc") || normalized.hasPrefix("fd") ||
                ["fe8", "fe9", "fea", "feb"].contains(String(normalized.prefix(3)))
        ) {
            return true
        }

        let octets = normalized.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        guard octets.count == 4, octets.allSatisfy({ value in value.map { 0...255 ~= $0 } == true }) else {
            return false
        }
        let first = octets[0]!
        let second = octets[1]!
        return first == 10 || first == 127 ||
            first == 169 && second == 254 ||
            first == 172 && 16...31 ~= second ||
            first == 192 && second == 168
    }
#endif

    func mapView(_ mapView: MLNMapView, didFinishLoading style: MLNStyle) {
        guard !released else { return }
        layersInstalled = false
        clearRenderedLayerState()
        installSourcesAndLayersIfNeeded(style: style)
        pendingRenderState.map { render($0, style: style) }
        applyZoomStep(pendingRenderState?.zoomStep)
    }

    func mapView(_ mapView: MLNMapView, didFailLoadingMapWithError error: Error) {
        useFallbackStyle()
    }

    func mapView(
        _ mapView: MLNMapView, tileDidTriggerAction operation: MLNTileOperation, x: Int, y: Int,
        z: Int, wrap: Int, overscaledZ: Int, sourceID: String
    ) {
        guard operation == .error, sourceID.hasPrefix("gt-vector-") else { return }
        DispatchQueue.main.async { [weak self] in self?.useFallbackStyle() }
    }

    func mapView(_ mapView: MLNMapView, glyphsDidError fontStack: [String], range: NSRange) {
        DispatchQueue.main.async { [weak self] in self?.useFallbackStyle() }
    }

    private func useFallbackStyle() {
        guard !released, usesRemoteStyle,
              let localStyle = Bundle.main.url(forResource: "MapLibrePrototypeStyle", withExtension: "json") else { return }
        usesRemoteStyle = false
        mapView.styleURL = localStyle
    }

    // One delegate method: MapLibre skips regionWillChangeAnimated when the reason variant exists.
    func mapView(_ mapView: MLNMapView, regionWillChangeWith reason: MLNCameraChangeReason, animated: Bool) {
        guard !released else { return }
        let gestures: MLNCameraChangeReason = [
            .gesturePan, .gesturePinch, .gestureRotate, .gestureZoomIn, .gestureZoomOut, .gestureOneFingerZoom, .gestureTilt,
        ]
        if reason.contains(.gesturePinch) {
            _ = onMapEvent(MapPlatformEventZoomGestureStarted(type: ZoomType.pinch))
        }
        if reason.contains(.gestureZoomIn) {
            _ = onMapEvent(MapPlatformEventZoomGestureStarted(type: ZoomType.doubletap))
        }
        if !reason.isDisjoint(with: gestures) {
            zoomSteps.cameraMovedElsewhere()
            _ = onMapEvent(MapPlatformEventUserCameraMoveStarted.shared)
        } else {
            _ = onMapEvent(MapPlatformEventCameraMoveStarted.shared)
        }
    }

    func mapView(_ mapView: MLNMapView, regionDidChangeAnimated animated: Bool) {
        reportSettledViewport()
    }

    func releaseResources() {
        guard !released else { return }
        released = true
        pendingRenderState = nil
        lastAppliedCamera = nil
        mapView.delegate = nil
        mapView.showsUserLocation = false
        mapView.disableLocationManager()
        mapView.removeFromSuperview()
        stopAttentionDisplayLink()
        lifecycleObservers.forEach(NotificationCenter.default.removeObserver)
        lifecycleObservers.removeAll()
        clearRenderedLayerState()
    }

    private func installSourcesAndLayersIfNeeded(style: MLNStyle) {
        guard !layersInstalled else { return }
        let stopsSource = MLNShapeSource(identifier: Self.stopsSourceID, shape: nil, options: nil)
        let vehiclesSource = MLNShapeSource(identifier: Self.vehiclesSourceID, shape: nil, options: nil)
        let attentionSource = MLNShapeSource(identifier: Self.attentionSourceID, shape: nil, options: nil)
        let polylinesSource = MLNShapeSource(identifier: Self.polylinesSourceID, shape: nil, options: nil)
        let emphasizedPolylinesSource = MLNShapeSource(identifier: Self.emphasizedPolylinesSourceID, shape: nil, options: nil)
        let userLocationSource = MLNShapeSource(identifier: Self.userLocationSourceID, shape: nil, options: nil)
        let userAccuracySource = MLNShapeSource(identifier: Self.userAccuracySourceID, shape: nil, options: nil)
        [stopsSource, vehiclesSource, attentionSource, polylinesSource, emphasizedPolylinesSource, userLocationSource, userAccuracySource]
            .forEach(style.addSource)

        let polylinesLayer = MLNLineStyleLayer(identifier: Self.polylinesLayerID, source: polylinesSource)
        polylinesLayer.lineColor = NSExpression(forKeyPath: Self.routeColorProperty)
        polylinesLayer.lineWidth = NSExpression(forKeyPath: Self.routeWidthProperty)
        polylinesLayer.lineOpacity = NSExpression(forKeyPath: Self.routeOpacityProperty)
        style.addLayer(polylinesLayer)

        // This layer is installed after the base routes so the focused route always stays on top.
        let emphasizedPolylinesLayer = MLNLineStyleLayer(
            identifier: Self.emphasizedPolylinesLayerID,
            source: emphasizedPolylinesSource
        )
        emphasizedPolylinesLayer.lineColor = NSExpression(forKeyPath: Self.routeColorProperty)
        emphasizedPolylinesLayer.lineWidth = NSExpression(forKeyPath: Self.routeWidthProperty)
        emphasizedPolylinesLayer.lineOpacity = NSExpression(forKeyPath: Self.routeOpacityProperty)
        style.addLayer(emphasizedPolylinesLayer)

        let accuracyFillLayer = MLNFillStyleLayer(identifier: Self.userAccuracyFillLayerID, source: userAccuracySource)
        accuracyFillLayer.fillColor = NSExpression(forConstantValue: UIColor(red: 0.10, green: 0.46, blue: 0.82, alpha: 1))
        accuracyFillLayer.fillOpacity = NSExpression(forConstantValue: 0.18)
        style.addLayer(accuracyFillLayer)

        let accuracyStrokeLayer = MLNLineStyleLayer(identifier: Self.userAccuracyStrokeLayerID, source: userAccuracySource)
        accuracyStrokeLayer.lineColor = NSExpression(forConstantValue: UIColor(red: 0.05, green: 0.28, blue: 0.63, alpha: 1))
        accuracyStrokeLayer.lineWidth = NSExpression(forConstantValue: 2)
        accuracyStrokeLayer.lineOpacity = NSExpression(forConstantValue: 0.75)
        style.addLayer(accuracyStrokeLayer)

        let stopsLayer = MLNCircleStyleLayer(identifier: Self.stopsLayerID, source: stopsSource)
        stopsLayer.predicate = NSPredicate(format: "%K == %@", Self.featureKindProperty, Self.clusterFeatureKind)
        stopsLayer.circleColor = NSExpression(forKeyPath: Self.markerColorProperty)
        stopsLayer.circleRadius = NSExpression(forKeyPath: Self.markerRadiusProperty)
        stopsLayer.circleStrokeColor = NSExpression(forKeyPath: Self.markerStrokeColorProperty)
        stopsLayer.circleStrokeWidth = NSExpression(forKeyPath: Self.markerStrokeWidthProperty)
        style.addLayer(stopsLayer)
        let dots = MLNCircleStyleLayer(identifier: Self.routeDotsLayerID, source: stopsSource)
        dots.predicate = NSPredicate(format: "%K == %@", Self.featureKindProperty, Self.routeDotKind)
        dots.maximumZoomLevel = Float(RouteStopStyle.shared.pinMinZoom)
        dots.circleColor = NSExpression(forConstantValue: UIColor.white)
        dots.circleRadius = NSExpression(forConstantValue: RouteStopStyle.shared.dotRadius)
        dots.circleStrokeColor = NSExpression(forKeyPath: Self.routeColorProperty)
        dots.circleStrokeWidth = NSExpression(forConstantValue: RouteStopStyle.shared.dotStrokeWidth)
        style.addLayer(dots)
        style.addLayer(stopPinLayer(source: stopsSource))

        let vehiclesLayer = MLNSymbolStyleLayer(identifier: Self.vehiclesLayerID, source: vehiclesSource)
        vehiclesLayer.iconImageName = NSExpression(forKeyPath: Self.vehicleBadgeImageProperty)
        vehiclesLayer.iconOpacity = NSExpression(forKeyPath: Self.vehicleOpacityProperty)
        vehiclesLayer.iconRotation = NSExpression(forKeyPath: Self.bearingProperty)
        vehiclesLayer.iconRotationAlignment = NSExpression(forConstantValue: "map")
        vehiclesLayer.iconAllowsOverlap = NSExpression(forConstantValue: true)
        vehiclesLayer.iconIgnoresPlacement = NSExpression(forConstantValue: true)
        style.addLayer(vehiclesLayer)

        // The route-coloured pulse stays below the static badge and is never hit-tested.
        let attentionLayer = MLNCircleStyleLayer(identifier: Self.attentionLayerID, source: attentionSource)
        attentionLayer.circleColor = NSExpression(forKeyPath: Self.attentionColorProperty)
        attentionLayer.circleRadius = NSExpression(forConstantValue: Self.attentionMinimumRadius)
        attentionLayer.circleOpacity = NSExpression(forConstantValue: Self.attentionMinimumSizeOpacity)
        style.insertLayer(attentionLayer, below: vehiclesLayer)

        // The base pin stays in place; this copy keeps the selected stop visible above vehicles.
        let selectedStopPinLayer = stopPinLayer(source: stopsSource, identifier: Self.selectedStopPinLayerID)
        selectedStopPinLayer.predicate = NSPredicate(format: "%K == YES", Self.stopPinSelectedProperty)
        style.addLayer(selectedStopPinLayer)

        let userLocationLayer = MLNCircleStyleLayer(identifier: Self.userLocationLayerID, source: userLocationSource)
        userLocationLayer.circleColor = NSExpression(forConstantValue: UIColor(red: 0.08, green: 0.40, blue: 0.75, alpha: 1))
        userLocationLayer.circleRadius = NSExpression(forConstantValue: 7)
        userLocationLayer.circleStrokeColor = NSExpression(forConstantValue: UIColor.white)
        userLocationLayer.circleStrokeWidth = NSExpression(forConstantValue: 3)
        style.addLayer(userLocationLayer)
        journeyLayers.install(style: style, below: attentionLayer)

        layersInstalled = true
    }

    private func render(_ state: MapRenderState, style: MLNStyle) {
        let stops = stopRenderInputs(state.stops, state.stopClusters)
        if lastStops != stops || lastStopSourceRevision != state.stopSourceRevision {
            updateStopPinImages(style: style, markers: state.stops)
            updateSource(
                style: style,
                identifier: Self.stopsSourceID,
                features: ordinaryStopFeatures(state.stops, sourceRevision: state.stopSourceRevision) +
                    clusterFeatures(state.stopClusters, sourceRevision: state.stopSourceRevision)
            )
            lastStops = stops
            lastStopSourceRevision = state.stopSourceRevision
        }
        if lastVehicleSourceRevision != state.vehicleSourceRevision {
            if lastVehicleBadgeRevision != state.vehicleBadgeRevision {
                updateBadgeImages(style: style, renderInput: vehicleBadgeRenderInput(state.vehicles))
                lastVehicleBadgeRevision = state.vehicleBadgeRevision
            }
            updateSource(
                style: style,
                identifier: Self.vehiclesSourceID,
                features: vehicleFeatures(state.vehicles, sourceRevision: state.vehicleSourceRevision)
            )
            lastVehicleSourceRevision = state.vehicleSourceRevision
        }
        if lastAttentionVehicleSourceRevision != state.vehicleSourceRevision {
            let markers = attentionMarkers(state.vehicles)
            updateSource(style: style, identifier: Self.attentionSourceID, features: attentionFeatures(markers))
            hasAttentionMarkers = !markers.isEmpty
            lastAttentionVehicleSourceRevision = state.vehicleSourceRevision
        }
        if lastPolylineSourceRevision != state.polylineSourceRevision {
            updateSource(
                style: style,
                identifier: Self.polylinesSourceID,
                features: polylineFeatures(state.polylines, emphasized: false)
            )
            updateSource(
                style: style,
                identifier: Self.emphasizedPolylinesSourceID,
                features: polylineFeatures(state.polylines, emphasized: true)
            )
            lastPolylineSourceRevision = state.polylineSourceRevision
        }
        let userLocation = userLocationRenderInput(state.userLocation)
        if lastUserLocation != userLocation {
            updateSource(style: style, identifier: Self.userLocationSourceID, features: userLocationFeatures(state.userLocation))
            updateSource(style: style, identifier: Self.userAccuracySourceID, features: userAccuracyFeatures(state.userLocation))
            lastUserLocation = userLocation
        }
        journeyLayers.render(state.journey, style: style)
        applyCameraIfNeeded(state.camera)
        journeyLayers.fitIfNeeded(mapView: mapView, overlay: state.journey)
        refreshAttentionAnimation()
    }

    /** Each renderer layer keeps its source and style layer; only its GeoJSON shape is replaced. */
    private func updateSource(style: MLNStyle, identifier: String, features: [[String: Any]]) {
        guard
            let source = style.source(withIdentifier: identifier) as? MLNShapeSource,
            let data = try? JSONSerialization.data(withJSONObject: ["type": "FeatureCollection", "features": features]),
            let shape = try? MLNShape(data: data, encoding: String.Encoding.utf8.rawValue)
        else { return }
        source.shape = shape
    }

    private func applyCoverageBounds(_ area: MapBounds?) {
        guard mapCoverage != area else { return }
        let screenBounds = defaultScreenBounds
        let minimumZoom = defaultMinimumZoom
        mapCoverage = area
        coverageViewportSize = .zero
        mapView.minimumZoomLevel = minimumZoom
        mapView.maximumScreenBounds = area.map {
            MLNCoordinateBounds(
                sw: CLLocationCoordinate2D(latitude: $0.south, longitude: $0.west),
                ne: CLLocationCoordinate2D(latitude: $0.north, longitude: $0.east)
            )
        } ?? screenBounds
        updateCoverageViewport()
    }

    private func updateCoverageViewport() {
        let size = mapView.bounds.size
        guard let area = mapCoverage, size != coverageViewportSize, size.width > 2, size.height > 2 else { return }
        let viewport = mapView.visibleCoordinateBounds
        let visibleWidth = viewport.ne.longitude - viewport.sw.longitude
        let visibleHeight = mercatorLatitude(viewport.ne.latitude) - mercatorLatitude(viewport.sw.latitude)
        let areaWidth = area.east - area.west
        let south = mercatorLatitude(area.south)
        let north = mercatorLatitude(area.north)
        let areaHeight = north - south
        let scale = max(visibleWidth / areaWidth, visibleHeight / areaHeight)
        guard scale.isFinite, scale > 0, visibleWidth > 0, visibleHeight > 0 else { return }
        // The SDK rounds viewport dimensions when constraining the camera. Keep one map point
        // inside each edge at the widest zoom to cover that difference throughout the zoom range.
        let longitudeInset = visibleWidth / (scale * Double(size.width))
        let latitudeInset = visibleHeight / (scale * Double(size.height))
        let minimum = mapView.zoomLevel + log2(max(
            visibleWidth / (areaWidth - 2 * longitudeInset),
            visibleHeight / (areaHeight - 2 * latitudeInset)
        ))
        guard minimum.isFinite else { return }
        coverageViewportSize = size
        mapView.maximumScreenBounds = MLNCoordinateBounds(
            sw: CLLocationCoordinate2D(latitude: latitude(fromMercator: south + latitudeInset),
                                       longitude: area.west + longitudeInset),
            ne: CLLocationCoordinate2D(latitude: latitude(fromMercator: north - latitudeInset),
                                       longitude: area.east - longitudeInset)
        )
        mapView.minimumZoomLevel = min(Self.maximumZoom, max(Self.minimumZoom, minimum))
    }

    private func mercatorLatitude(_ latitude: CLLocationDegrees) -> Double {
        asinh(tan(latitude * .pi / 180))
    }

    private func latitude(fromMercator value: Double) -> CLLocationDegrees {
        atan(sinh(value)) * 180 / .pi
    }

    private func applyCameraIfNeeded(_ command: MapCameraCommand) {
        guard lastAppliedCameraRevision != command.revision else {
            applyViewportInsets(command.viewportInsets)
            return
        }
        guard isCoordinateValid(command.center), command.zoom.isFinite else { return }
        if let route = command.routeBounds {
            guard !mapView.bounds.isEmpty else { return }
            lastAppliedCameraRevision = command.revision
            lastAppliedCamera = nil
            zoomSteps.cameraMovedElsewhere()
            frameRoute(route, insets: command.viewportInsets)
            DispatchQueue.main.async { [weak self] in self?.reportSettledViewport() }
            return
        }
        let target = CLLocationCoordinate2D(latitude: command.center.latitude, longitude: command.center.longitude)
        let nextCamera = AppliedCamera(
            latitude: command.center.latitude,
            longitude: command.center.longitude,
            zoom: command.zoom,
            bottomOcclusionFraction: normalizedBottomOcclusionFraction(command.viewportInsets)
        )
        let preservedScreenPoint = (command.animated ? nil : lastAppliedCamera)
            .flatMap { previous in shouldPreserveScreenAnchor(previous, nextCamera) ? mapView.convert(target, toPointTo: mapView) : nil }
        applyViewportInsets(command.viewportInsets)
        mapView.setCenter(
            target,
            zoomLevel: min(max(command.zoom, Self.minimumZoom), Self.maximumZoom),
            animated: command.animated
        )
        if let originalPoint = preservedScreenPoint {
            let centeredPoint = mapView.convert(target, toPointTo: mapView)
            let compensatedCenter = mapView.convert(
                CGPoint(
                    x: centeredPoint.x * 2 - originalPoint.x,
                    y: centeredPoint.y * 2 - originalPoint.y
                ),
                toCoordinateFrom: mapView
            )
            if CLLocationCoordinate2DIsValid(compensatedCenter) {
                mapView.setCenter(
                    compensatedCenter,
                    zoomLevel: min(max(command.zoom, Self.minimumZoom), Self.maximumZoom),
                    animated: false
                )
            }
        }
        lastAppliedCameraRevision = command.revision
        lastAppliedCamera = nextCamera
        zoomSteps.cameraMovedElsewhere()
        if !command.animated { DispatchQueue.main.async { [weak self] in self?.reportSettledViewport() } }
    }

    private func frameRoute(_ route: MapRouteBounds, insets: MapViewportInsets) {
        let visible = MLNCoordinateBounds(
            sw: CLLocationCoordinate2D(latitude: route.southwest.latitude, longitude: route.southwest.longitude),
            ne: CLLocationCoordinate2D(latitude: route.northeast.latitude, longitude: route.northeast.longitude)
        )
        let margin = min(52, min(mapView.bounds.width, mapView.bounds.height) / 4)
        applyViewportInsets(insets)
        mapView.setVisibleCoordinateBounds(
            visible,
            edgePadding: UIEdgeInsets(top: margin, left: margin, bottom: margin, right: margin),
            animated: false,
            completionHandler: nil
        )
        if mapView.zoomLevel > 16 { mapView.setZoomLevel(16, animated: false) }
    }

    private func applyViewportInsets(_ insets: MapViewportInsets) {
        let fraction = insets.bottomOcclusionFraction.isFinite
            ? min(max(insets.bottomOcclusionFraction, 0), Self.maximumBottomOcclusionFraction)
            : 0
        mapView.contentInset = UIEdgeInsets(top: 0, left: 0, bottom: bounds.height * fraction, right: 0)
    }

    private func normalizedBottomOcclusionFraction(_ insets: MapViewportInsets) -> Double {
        insets.bottomOcclusionFraction.isFinite
            ? min(max(insets.bottomOcclusionFraction, 0), Self.maximumBottomOcclusionFraction)
            : 0
    }

    private func shouldPreserveScreenAnchor(_ previous: AppliedCamera, _ current: AppliedCamera) -> Bool {
        previous.bottomOcclusionFraction > 0 &&
            current.bottomOcclusionFraction == 0 &&
            previous.latitude == current.latitude &&
            previous.longitude == current.longitude &&
            previous.zoom == current.zoom
    }

    private func ordinaryStopFeatures(_ markers: [MapStopMarker], sourceRevision: Int64) -> [[String: Any]] {
        markers
            .filter { !$0.stableId.isEmpty && isCoordinateValid($0.position) }
            // Common metadata declares route-highlight priority; preserve it before the renderer cap.
            .sorted(by: { (first: MapStopMarker, second: MapStopMarker) in
                if first.routeHighlight.isHighlighted != second.routeHighlight.isHighlighted {
                    return first.routeHighlight.isHighlighted
                }
                return first.stableId < second.stableId
            })
            .enumerated()
            .filter { $0.offset < Self.maximumStopMarkers || $0.element.isSelected }
            .map(\.element)
            .flatMap { marker -> [[String: Any]] in
                let pin = marker.pinArtwork.imageId
                let stop = feature(
                    id: marker.stableId,
                    coordinates: [marker.position.longitude, marker.position.latitude],
                    properties: [
                        Self.featureIDProperty: marker.stableId,
                        Self.featureKindProperty: Self.stopFeatureKind,
                        Self.sourceRevisionProperty: String(sourceRevision),
                        Self.accessibilityLabelProperty: marker.accessibilityLabel,
                        Self.stopPinProperty: pin,
                        Self.stopPinScaleProperty: marker.pinScale,
                        Self.stopPinSelectedProperty: marker.isSelected,
                    ]
                )
                guard let dot = marker.routeDot else { return [stop] }
                return [stop, feature(
                    id: marker.stableId,
                    coordinates: [dot.position.longitude, dot.position.latitude],
                    properties: [
                        Self.featureIDProperty: marker.stableId,
                        Self.featureKindProperty: Self.routeDotKind,
                        Self.sourceRevisionProperty: String(sourceRevision),
                        Self.routeColorProperty: mapColor(dot.colorArgb),
                    ]
                )]
            }
    }

    private func clusterFeatures(_ clusters: [MapStopCluster], sourceRevision: Int64) -> [[String: Any]] {
        clusters
            .filter { !$0.stableId.isEmpty && $0.stopCount > 1 && isCoordinateValid($0.position) }
            .sorted(by: { $0.stableId < $1.stableId })
            .prefix(Self.maximumStopMarkers)
            .map { cluster in
                feature(
                    id: cluster.stableId,
                    coordinates: [cluster.position.longitude, cluster.position.latitude],
                    properties: [
                        Self.featureIDProperty: cluster.stableId,
                        Self.featureKindProperty: Self.clusterFeatureKind,
                        Self.sourceRevisionProperty: String(sourceRevision),
                        Self.accessibilityLabelProperty: cluster.accessibilityLabel,
                        Self.markerColorProperty: Self.clusterColor,
                        Self.markerRadiusProperty: Self.clusterRadius,
                        Self.markerStrokeColorProperty: Self.defaultStopStrokeColor,
                        Self.markerStrokeWidthProperty: Self.defaultStopStrokeWidth,
                        Self.clusterCountProperty: cluster.stopCount,
                    ]
                )
            }
    }

    @objc private func handleMapTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        let point = recognizer.location(in: mapView)
        let pinHitRect = CGRect(x: point.x - 0.5, y: point.y - 0.5, width: 1, height: 1)
        let visibleStop = entityFeature(
            in: pinHitRect, layerID: Self.selectedStopPinLayerID, kind: Self.stopFeatureKind
        ) ?? entityFeature(
            in: pinHitRect, layerID: Self.stopPinLayerID(sourceID: Self.stopsSourceID), kind: Self.stopFeatureKind
        ) ?? entityFeature(
            in: pinHitRect, layerID: Self.routeDotsLayerID, kind: Self.routeDotKind
        )
        if let stop = visibleStop {
            _ = onMapEvent(MapPlatformEventStopTapped(stopId: stop.id, sourceRevision: stop.sourceRevision))
            return
        }
        let halfTarget = Self.minimumVehicleTargetPoints / 2
        let hitRect = CGRect(
            x: point.x - halfTarget,
            y: point.y - halfTarget,
            width: Self.minimumVehicleTargetPoints,
            height: Self.minimumVehicleTargetPoints
        )
        if let vehicle = entityFeature(in: hitRect, layerID: Self.vehiclesLayerID, kind: Self.vehicleFeatureKind) {
            _ = onMapEvent(MapPlatformEventVehicleTapped(vehicleId: vehicle.id, sourceRevision: vehicle.sourceRevision))
            return
        }
        let coordinate = mapView.convert(point, toCoordinateFrom: mapView)
        guard CLLocationCoordinate2DIsValid(coordinate) else { return }
        _ = onMapEvent(MapPlatformEventMapTapped(
            point: GeoPoint(latitude: coordinate.latitude, longitude: coordinate.longitude),
            screen: MapScreenPoint(x: Float(point.x), y: Float(point.y))
        ))
    }

    @objc private func handleMapLongPress(_ recognizer: UILongPressGestureRecognizer) {
        guard recognizer.state == .began else { return }
        let location = recognizer.location(in: mapView)
        let coordinate = mapView.convert(location, toCoordinateFrom: mapView)
        guard CLLocationCoordinate2DIsValid(coordinate) else { return }
        _ = onMapEvent(MapPlatformEventMapLongPressed(
            point: GeoPoint(latitude: coordinate.latitude, longitude: coordinate.longitude),
            screen: MapScreenPoint(x: Float(location.x), y: Float(location.y))
        ))
    }

    private func entityFeature(in rect: CGRect, layerID: String, kind: String) -> (id: String, sourceRevision: Int64)? {
        mapView.visibleFeatures(in: rect, styleLayerIdentifiers: [layerID]).lazy.compactMap { feature in
            guard
                feature.attribute(forKey: Self.featureKindProperty) as? String == kind,
                let id = feature.attribute(forKey: Self.featureIDProperty) as? String,
                !id.isEmpty,
                let revisionValue = feature.attribute(forKey: Self.sourceRevisionProperty) as? String,
                let revision = Int64(revisionValue)
            else { return nil }
            return (id, revision)
        }.first
    }

    private func reportSettledViewport() {
        guard !released, !mapView.bounds.isEmpty else { return }
        let centerCoordinate = mapView.centerCoordinate
        let center = GeoPoint(latitude: centerCoordinate.latitude, longitude: centerCoordinate.longitude)
        guard isCoordinateValid(center), mapView.zoomLevel.isFinite else { return }
        let corners = [
            CGPoint(x: mapView.bounds.minX, y: mapView.bounds.minY),
            CGPoint(x: mapView.bounds.maxX, y: mapView.bounds.minY),
            CGPoint(x: mapView.bounds.minX, y: mapView.bounds.maxY),
            CGPoint(x: mapView.bounds.maxX, y: mapView.bounds.maxY),
        ]
        let radius = corners.map { corner -> Double in
            let coordinate = mapView.convert(corner, toCoordinateFrom: mapView)
            return distanceMeters(
                from: center,
                to: GeoPoint(latitude: coordinate.latitude, longitude: coordinate.longitude)
            )
        }.max() ?? 0
        guard radius.isFinite, radius > 0 else { return }
        _ = onViewportSettled(
            MapViewport(
                center: center,
                radiusMeters: Int32(min(50_000, max(1, Int(ceil(radius))))),
                zoom: mapView.zoomLevel
            )
        )
    }

    private func distanceMeters(from: GeoPoint, to: GeoPoint) -> Double {
        let latitudeDelta = (to.latitude - from.latitude) * .pi / 180
        let longitudeDelta = (to.longitude - from.longitude) * .pi / 180
        let firstLatitude = from.latitude * .pi / 180
        let secondLatitude = to.latitude * .pi / 180
        let a = pow(sin(latitudeDelta / 2), 2) +
            cos(firstLatitude) * cos(secondLatitude) * pow(sin(longitudeDelta / 2), 2)
        return Self.earthRadiusMeters * 2 * atan2(sqrt(a), sqrt(1 - a))
    }

    private static func stopPinLayerID(sourceID: String) -> String {
        "\(sourceID)-pins"
    }

    private func stopPinLayer(source: MLNShapeSource, identifier: String? = nil) -> MLNSymbolStyleLayer {
        let layer = MLNSymbolStyleLayer(identifier: identifier ?? Self.stopPinLayerID(sourceID: source.identifier), source: source)
        layer.minimumZoomLevel = Float(RouteStopStyle.shared.pinMinZoom)
        layer.iconImageName = NSExpression(forKeyPath: Self.stopPinProperty)
        layer.iconScale = NSExpression(forKeyPath: Self.stopPinScaleProperty)
        layer.iconAnchor = NSExpression(forConstantValue: "bottom")
        layer.iconPadding = NSExpression(forConstantValue: 0)
        layer.iconAllowsOverlap = NSExpression(forConstantValue: true)
        layer.iconIgnoresPlacement = NSExpression(forConstantValue: true)
        return layer
    }

    private func updateStopPinImages(style: MLNStyle, markers: [MapStopMarker]) {
        var retained: Set<String> = []
        for marker in markers {
            for pin in [marker.routeHighlight.pinArtwork, marker.routeHighlight.selectedPinArtwork] {
                let id = pin.imageId
                guard retained.insert(id).inserted, !stopPinImageNames.contains(id) else { continue }
                style.setImage(stopPinImage(pin), forName: id)
            }
        }
        for obsolete in stopPinImageNames.subtracting(retained) {
            style.removeImage(forName: obsolete)
        }
        stopPinImageNames = retained
    }

    private func stopPinImage(_ pin: StopPinArtwork) -> UIImage {
        let size = CGSize(width: CGFloat(pin.width), height: CGFloat(pin.height))
        return UIGraphicsImageRenderer(size: size).image { context in
            if !pin.badges.isEmpty {
                context.cgContext.saveGState()
                context.cgContext.translateBy(x: 0, y: CGFloat(pin.cardTop))
                drawStopRouteCard(pin)
                context.cgContext.restoreGState()
            }
            context.cgContext.translateBy(x: size.width / 2, y: CGFloat(pin.bodyTop))
            context.cgContext.scaleBy(x: CGFloat(pin.bodyScale), y: CGFloat(pin.bodyScale))
            drawStopPinBody(pin)
        }
    }

    private func drawStopRouteCard(_ pin: StopPinArtwork) {
        let card = CGRect(x: 0, y: 0, width: CGFloat(pin.cardWidth), height: CGFloat(pin.cardHeight))
        UIColor(argb: 0xFFD6D8DC).setFill()
        let cornerRadius = CGFloat(StopPinArtworkKt.StopRouteCardCornerRadius)
        UIBezierPath(roundedRect: card, cornerRadius: cornerRadius).fill()
        UIColor.white.setFill()
        let inset: CGFloat = 0.75
        UIBezierPath(roundedRect: card.insetBy(dx: inset, dy: inset), cornerRadius: cornerRadius - inset).fill()

        for (index, badge) in pin.badges.enumerated() {
            let x = CGFloat(pin.badgeX)
            let y = CGFloat(pin.badgeY(index: Int32(index)))
            let width = CGFloat(pin.badgeWidth)
            UIColor(argb: badge.backgroundArgb).setFill()
            let badgeRadius = CGFloat(StopPinArtworkKt.StopRouteBadgeCornerRadius)
            UIBezierPath(roundedRect: CGRect(x: x, y: y, width: width, height: 15), cornerRadius: badgeRadius).fill()

            let label = badge.label as NSString
            let font = UIFont.boldSystemFont(ofSize: 9)
            let labelWidth = label.size(withAttributes: [.font: font]).width
            let labelFont = UIFont.boldSystemFont(ofSize: labelWidth > width - 4 ? 9 * (width - 4) / labelWidth : 9)
            let attributes: [NSAttributedString.Key: Any] = [
                .font: labelFont,
                .foregroundColor: UIColor(argb: badge.textArgb),
            ]
            let labelSize = label.size(withAttributes: attributes)
            label.draw(at: CGPoint(x: x + width / 2 - labelSize.width / 2, y: y + 7.5 - labelSize.height / 2),
                       withAttributes: attributes)
        }
    }

    private func drawStopPinBody(_ pin: StopPinArtwork) {
        UIColor(argb: pin.outlineArgb).setFill()
        let tip = UIBezierPath()
        tip.move(to: CGPoint(x: -5, y: 20))
        tip.addLine(to: CGPoint(x: 5, y: 20))
        tip.addLine(to: CGPoint(x: 0, y: 28))
        tip.close()
        tip.fill()
        UIBezierPath(roundedRect: CGRect(x: -12, y: 0, width: 24, height: 23), cornerRadius: 7).fill()

        let background = UIColor(argb: pin.backgroundArgb)
        background.setFill()
        UIBezierPath(roundedRect: CGRect(x: -10, y: 2, width: 20, height: 19), cornerRadius: 5).fill()

        UIColor(argb: pin.glyphArgb).setFill()
        UIBezierPath(roundedRect: CGRect(x: -6, y: 5, width: 12, height: 11), cornerRadius: 2).fill()
        UIBezierPath(roundedRect: CGRect(x: -5, y: 15, width: 3, height: 3), cornerRadius: 1).fill()
        UIBezierPath(roundedRect: CGRect(x: 2, y: 15, width: 3, height: 3), cornerRadius: 1).fill()
        background.setFill()
        UIBezierPath(roundedRect: CGRect(x: -4.5, y: 6.5, width: 9, height: 4.5), cornerRadius: 1).fill()
        UIBezierPath(ovalIn: CGRect(x: -4.3, y: 12.7, width: 1.6, height: 1.6)).fill()
        UIBezierPath(ovalIn: CGRect(x: 2.7, y: 12.7, width: 1.6, height: 1.6)).fill()
    }

    private func updateBadgeImages(style: MLNStyle, renderInput: VehicleBadgeRenderInput) {
        let retainedStyles = Set(renderInput.styles)
        badgeImageNames.keys.filter { !retainedStyles.contains($0) }.forEach { badgeStyle in
            if let imageName = badgeImageNames.removeValue(forKey: badgeStyle) {
                style.removeImage(forName: imageName)
                style.removeImage(forName: imageName + Self.neutralBadgeSuffix)
            }
        }
        renderInput.styles.forEach { badgeStyle in
            guard badgeImageNames[badgeStyle] == nil else { return }
            nextBadgeImageIndex += 1
            let imageName = "gt-vehicle-badge-\(nextBadgeImageIndex)"
            style.setImage(badgeStyle.image(), forName: imageName)
            style.setImage(badgeStyle.image(directional: false), forName: imageName + Self.neutralBadgeSuffix)
            badgeImageNames[badgeStyle] = imageName
        }
        if renderInput.needsOverflow && style.image(forName: Self.overflowBadgeImageName) == nil {
            let badge = VehicleBadgeStyle(label: "?", backgroundArgb: 0xFF455A64, textArgb: 0xFFFFFFFF, stale: false)
            style.setImage(badge.image(), forName: Self.overflowBadgeImageName)
            style.setImage(badge.image(directional: false), forName: Self.overflowBadgeImageName + Self.neutralBadgeSuffix)
        }
    }

    private func attentionMarkers(_ markers: [MapVehicleMarker]) -> [MapVehicleMarker] {
        Array(markers
            .filter { !$0.stableId.isEmpty && !$0.stableRouteId.isEmpty && isCoordinateValid($0.position) }
            .sorted { $0.stableId < $1.stableId }
            .prefix(Self.maximumAttentionMarkers))
    }

    private func attentionFeatures(_ markers: [MapVehicleMarker]) -> [[String: Any]] {
        markers.map { marker in
            let color = marker.routeColorArgb | 0xFF000000
            return feature(
                id: marker.stableId,
                coordinates: [marker.position.longitude, marker.position.latitude],
                properties: [
                    Self.attentionColorProperty: mapColor(color),
                ]
            )
        }
    }

    private func installAttentionLifecycleObservers() {
        let center = NotificationCenter.default
        lifecycleObservers = [
            center.addObserver(forName: UIAccessibility.reduceMotionStatusDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                self.isReduceMotionEnabled = UIAccessibility.isReduceMotionEnabled
                self.refreshAttentionAnimation()
            },
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                self.isApplicationActive = true
                self.refreshAttentionAnimation()
            },
            center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                self.isApplicationActive = false
                self.refreshAttentionAnimation()
            },
        ]
    }

    private var shouldAnimateAttention: Bool {
        isInWindow && isApplicationActive && !isReduceMotionEnabled && hasAttentionMarkers && layersInstalled && !released
    }

    private func refreshAttentionAnimation() {
        guard !released, layersInstalled else { return }
        guard shouldAnimateAttention else {
            stopAttentionDisplayLink()
            renderAttentionFrame(now: nil)
            return
        }
        renderAttentionFrame(now: CACurrentMediaTime())
        if attentionDisplayLink == nil {
            let displayLink = CADisplayLink(target: self, selector: #selector(attentionTick(_:)))
            displayLink.preferredFramesPerSecond = Self.attentionFramesPerSecond
            displayLink.add(to: .main, forMode: .common)
            attentionDisplayLink = displayLink
        }
    }

    private func stopAttentionDisplayLink() {
        attentionDisplayLink?.invalidate()
        attentionDisplayLink = nil
    }

    @objc private func attentionTick(_ displayLink: CADisplayLink) {
        guard shouldAnimateAttention else {
            refreshAttentionAnimation()
            return
        }
        renderAttentionFrame(now: displayLink.timestamp)
    }

    /** Nil keeps one static filled 1.15× circle for Reduce Motion and while the ticker is suspended. */
    private func renderAttentionFrame(now: CFTimeInterval?) {
        guard let style = mapView.style else { return }
        let ring = style.layer(withIdentifier: Self.attentionLayerID) as? MLNCircleStyleLayer
        guard hasAttentionMarkers else {
            ring?.circleOpacity = NSExpression(forConstantValue: 0)
            return
        }
        guard let now else {
            ring?.circleRadius = NSExpression(forConstantValue: Self.attentionMinimumRadius)
            ring?.circleOpacity = NSExpression(forConstantValue: Self.attentionMinimumSizeOpacity)
            return
        }
        let phase = now.truncatingRemainder(dividingBy: Self.attentionCycleDuration) / Self.attentionCycleDuration
        let progress = (1 - cos(phase * 2 * .pi)) / 2
        ring?.circleRadius = NSExpression(
            forConstantValue: Self.attentionMinimumRadius +
                (Self.attentionMaximumRadius - Self.attentionMinimumRadius) * progress
        )
        ring?.circleOpacity = NSExpression(
            forConstantValue: Self.attentionMinimumSizeOpacity -
                (Self.attentionMinimumSizeOpacity - Self.attentionMaximumSizeOpacity) * progress
        )
    }

    private func vehicleFeatures(_ markers: [MapVehicleMarker], sourceRevision: Int64) -> [[String: Any]] {
        markers
            .filter { !$0.stableId.isEmpty && !$0.stableRouteId.isEmpty && isCoordinateValid($0.position) }
            .sorted(by: { (first: MapVehicleMarker, second: MapVehicleMarker) in first.stableId < second.stableId })
            .prefix(Self.maximumVehicleMarkers)
            .map { marker in
                var properties: [String: Any] = [
                    Self.featureIDProperty: marker.stableId,
                    Self.featureKindProperty: Self.vehicleFeatureKind,
                    Self.sourceRevisionProperty: String(sourceRevision),
                    Self.vehicleBadgeImageProperty: (badgeImageNames[badgeStyle(marker)] ?? Self.overflowBadgeImageName)
                        + (marker.bearingDegrees == nil ? Self.neutralBadgeSuffix : ""),
                    Self.vehicleOpacityProperty: marker.isStale ? Self.staleVehicleOpacity : 1.0,
                    Self.positionKindProperty: marker.positionKind.name,
                ]
                if let bearing = marker.bearingDegrees?.doubleValue, bearing.isFinite {
                    properties[Self.bearingProperty] = normalizedBearing(bearing)
                } else {
                    properties[Self.bearingProperty] = Self.defaultVehicleBearing
                }
                return feature(
                    id: marker.stableId,
                    coordinates: [marker.position.longitude, marker.position.latitude],
                    properties: properties
                )
            }
    }

    private func polylineFeatures(_ polylines: [MapPolyline], emphasized: Bool) -> [[String: Any]] {
        polylines
            .prefix(Self.maximumPolylines)
            .filter { $0.isEmphasized == emphasized && !$0.stableRouteId.isEmpty }
            .enumerated()
            .compactMap { (index: Int, polyline: MapPolyline) -> [String: Any]? in
                let points = Array(polyline.points.filter(isCoordinateValid).prefix(Self.maximumPolylinePoints))
                guard points.count >= 2, zip(points, points.dropFirst()).contains(where: { $0 != $1 }) else { return nil }
                return [
                    "type": "Feature",
                    "id": "polyline-\(index)",
                    "properties": [
                        Self.routeColorProperty: mapColor(polyline.routeColorArgb),
                        Self.routeWidthProperty: safePolylineWidth(polyline.strokeWidth),
                        Self.routeOpacityProperty: safePolylineOpacity(polyline.opacity),
                    ],
                    "geometry": [
                        "type": "LineString",
                        "coordinates": points.map { [$0.longitude, $0.latitude] },
                    ],
                ]
            }
    }

    private func userLocationFeatures(_ location: UserLocationFix?) -> [[String: Any]] {
        guard let location, location.precision == .precise, isCoordinateValid(location.point) else { return [] }
        return [feature(id: "user", coordinates: [location.point.longitude, location.point.latitude], properties: [:])]
    }

    private func userAccuracyFeatures(_ location: UserLocationFix?) -> [[String: Any]] {
        guard
            let location,
            isCoordinateValid(location.point),
            location.accuracyMeters.isFinite,
            location.accuracyMeters >= 0
        else { return [] }
        let ring = accuracyRing(center: location.point, accuracyMeters: location.accuracyMeters)
        guard ring.count >= Self.minimumPolygonPoints else { return [] }
        return [[
            "type": "Feature",
            "properties": [:],
            "geometry": ["type": "Polygon", "coordinates": [ring]],
        ]]
    }

    private func feature(id: String, coordinates: [Double], properties: [String: Any]) -> [String: Any] {
        [
            "type": "Feature",
            "id": id,
            "properties": properties,
            "geometry": ["type": "Point", "coordinates": coordinates],
        ]
    }

    private func accuracyRing(center: GeoPoint, accuracyMeters: Double) -> [[Double]] {
        let latitudeRadians = center.latitude * .pi / 180
        let longitudeRadians = center.longitude * .pi / 180
        let angularDistance = accuracyMeters / Self.earthRadiusMeters
        var ring = (0..<Self.accuracySegments).map { index -> [Double] in
            let bearing = 2 * .pi * Double(index) / Double(Self.accuracySegments)
            let destinationLatitude = asin(
                sin(latitudeRadians) * cos(angularDistance) +
                    cos(latitudeRadians) * sin(angularDistance) * cos(bearing)
            )
            let destinationLongitude = longitudeRadians + atan2(
                sin(bearing) * sin(angularDistance) * cos(latitudeRadians),
                cos(angularDistance) - sin(latitudeRadians) * sin(destinationLatitude)
            )
            let latitude = destinationLatitude * 180 / .pi
            let longitude = ((destinationLongitude * 180 / .pi + 540).truncatingRemainder(dividingBy: 360)) - 180
            return [longitude, latitude]
        }
        if let first = ring.first { ring.append(first) }
        return ring
    }

    private func isCoordinateValid(_ point: GeoPoint) -> Bool {
        point.latitude.isFinite && point.longitude.isFinite &&
            (-90...90).contains(point.latitude) && (-180...180).contains(point.longitude)
    }

    private func mapColor(_ color: Int64) -> String {
        String(format: "#%06llX", color & 0xFFFFFF)
    }

    private func safePolylineWidth(_ value: Double) -> Double {
        guard value.isFinite else { return 4 }
        return min(max(value, 1), 10)
    }

    /// Route colors are contrast-validated on land only when every emitted line is fully opaque.
    private func safePolylineOpacity(_ value: Double) -> Double { 1 }

    private func normalizedBearing(_ bearing: Double) -> Double {
        (bearing.truncatingRemainder(dividingBy: 360) + 360).truncatingRemainder(dividingBy: 360)
    }

    private func badgeStyle(_ marker: MapVehicleMarker) -> VehicleBadgeStyle {
        VehicleBadgeStyle(
            label: nativeBadgeLabel(marker.routeLabel),
            backgroundArgb: marker.routeColorArgb | 0xFF000000,
            textArgb: marker.routeTextColorArgb | 0xFF000000,
            stale: marker.isStale
        )
    }

    /** Exact badge inputs are separate from geometry, so interpolation never recreates bitmaps. */
    private func vehicleBadgeRenderInput(_ markers: [MapVehicleMarker]) -> VehicleBadgeRenderInput {
        let allStyles = Array(
            Set(
                markers
                    .filter { !$0.stableId.isEmpty && !$0.stableRouteId.isEmpty && isCoordinateValid($0.position) }
                    .map(badgeStyle)
            )
        )
        .sorted { $0.sortKey < $1.sortKey }
        return VehicleBadgeRenderInput(
            styles: Array(allStyles.prefix(Self.maximumVehicleBadgeImages)),
            needsOverflow: allStyles.count > Self.maximumVehicleBadgeImages
        )
    }

    /** Exact, bounded values consumed by the stop source, including a11y labels. */
    private func stopRenderInputs(
        _ markers: [MapStopMarker],
        _ clusters: [MapStopCluster]
    ) -> [StopRenderInput] {
        let valid = markers.filter { !$0.stableId.isEmpty && isCoordinateValid($0.position) }
        let ordinary = valid.filter { !$0.isSelected }.sorted {
            if $0.routeHighlight.isHighlighted != $1.routeHighlight.isHighlighted {
                return $0.routeHighlight.isHighlighted
            }
            return $0.stableId < $1.stableId
        }
        let selected = valid.filter { $0.isSelected }.min { $0.stableId < $1.stableId }
        let stops = (Array(ordinary.prefix(Self.maximumStopMarkers)) + [selected].compactMap { $0 })
            .map {
                StopRenderInput(
                    kind: Self.stopFeatureKind,
                    id: $0.stableId,
                    position: RenderCoordinate($0.position),
                    accessibilityLabel: $0.accessibilityLabel,
                    isSelected: $0.isSelected,
                    pinImageId: $0.pinArtwork.imageId,
                    pinScale: $0.pinScale,
                    dotPosition: $0.routeDot.map { RenderCoordinate($0.position) },
                    dotColor: $0.routeDot?.colorArgb,
                    count: nil
                )
            }
        let clusterItems = clusters
            .filter { !$0.stableId.isEmpty && $0.stopCount > 1 && isCoordinateValid($0.position) }
            .sorted { $0.stableId < $1.stableId }
            .prefix(Self.maximumStopMarkers)
            .map {
                StopRenderInput(
                    kind: Self.clusterFeatureKind,
                    id: $0.stableId,
                    position: RenderCoordinate($0.position),
                    accessibilityLabel: $0.accessibilityLabel,
                    isSelected: false,
                    pinImageId: "",
                    pinScale: 0,
                    dotPosition: nil,
                    dotColor: nil,
                    count: $0.stopCount
                )
            }
        return stops + clusterItems
    }

    private func userLocationRenderInput(_ location: UserLocationFix?) -> UserLocationRenderInput? {
        guard
            let location,
            isCoordinateValid(location.point),
            location.accuracyMeters.isFinite,
            location.accuracyMeters >= 0
        else { return nil }
        return UserLocationRenderInput(
            position: RenderCoordinate(location.point),
            accuracyMeters: location.accuracyMeters,
            precision: location.precision.name
        )
    }

    private func clearRenderedLayerState() {
        journeyLayers.clearRendered()
        lastStops = nil
        lastStopSourceRevision = nil
        lastPolylineSourceRevision = nil
        lastUserLocation = nil
        lastVehicleSourceRevision = nil
        lastVehicleBadgeRevision = nil
        lastAttentionVehicleSourceRevision = nil
        stopPinImageNames.removeAll()
        badgeImageNames.removeAll()
        nextBadgeImageIndex = 0
        hasAttentionMarkers = false
    }

    private static let stopsSourceID = "gt-stops-source"
    private static let vehiclesSourceID = "gt-vehicles-source"
    private static let attentionSourceID = "gt-vehicle-attention-source"
    private static let polylinesSourceID = "gt-polylines-source"
    private static let emphasizedPolylinesSourceID = "gt-emphasized-polylines-source"
    private static let userLocationSourceID = "gt-user-location-source"
    private static let userAccuracySourceID = "gt-user-accuracy-source"
    private static let routeDotsLayerID = "gt-route-stop-dots"
    private static let routeDotKind = "routeStopDot"
    private static let stopsLayerID = "gt-stops-layer"
    private static let selectedStopPinLayerID = "gt-selected-stop-pins"
    private static let vehiclesLayerID = "gt-vehicles-layer"
    private static let attentionLayerID = "gt-vehicle-attention-layer"
    private static let polylinesLayerID = "gt-polylines-layer"
    private static let emphasizedPolylinesLayerID = "gt-emphasized-polylines-layer"
    private static let userLocationLayerID = "gt-user-location-layer"
    private static let userAccuracyFillLayerID = "gt-user-accuracy-fill-layer"
    private static let userAccuracyStrokeLayerID = "gt-user-accuracy-stroke-layer"
    private static let routeColorProperty = "routeColor"
    private static let routeWidthProperty = "routeWidth"
    private static let routeOpacityProperty = "routeOpacity"
    private static let bearingProperty = "bearing"
    private static let positionKindProperty = "positionKind"
    private static let vehicleBadgeImageProperty = "vehicleBadgeImage"
    private static let vehicleOpacityProperty = "vehicleOpacity"
    private static let attentionColorProperty = "attentionColor"
    private static let featureIDProperty = "featureId"
    private static let featureKindProperty = "featureKind"
    private static let sourceRevisionProperty = "sourceRevision"
    private static let accessibilityLabelProperty = "accessibilityLabel"
    private static let stopPinProperty = "stopPin"
    private static let stopPinScaleProperty = "stopPinScale"
    private static let stopPinSelectedProperty = "stopPinSelected"
    private static let markerColorProperty = "markerColor"
    private static let markerRadiusProperty = "markerRadius"
    private static let markerStrokeColorProperty = "markerStrokeColor"
    private static let markerStrokeWidthProperty = "markerStrokeWidth"
    private static let clusterCountProperty = "clusterCount"
    private static let stopFeatureKind = "stop"
    private static let clusterFeatureKind = "cluster"
    private static let vehicleFeatureKind = "vehicle"
    private static let clusterColor = "#264653"
    private static let clusterRadius = 12
    private static let defaultStopStrokeColor = "#FFFFFF"
    private static let defaultStopStrokeWidth = 2.0
    private static let maximumStopMarkers = 1_000
    private static let maximumVehicleMarkers = 2_000
    private static let maximumVehicleBadgeImages = 256
    private static let neutralBadgeSuffix = "-neutral"
    private static let defaultVehicleBearing = 0.0
    private static let maximumAttentionMarkers = 32
    private static let maximumPolylines = 256
    private static let maximumPolylinePoints = 20_000
    private static let minimumPolygonPoints = 4
    private static let minimumZoom = 0.0
    private static let maximumZoom = 22.0
    private static let maximumBottomOcclusionFraction = 0.75
    private static let accuracySegments = 64
    private static let earthRadiusMeters = 6_371_008.8
    private static let minimumVehicleTargetPoints: CGFloat = 44
    private static let overflowBadgeImageName = "gt-vehicle-badge-overflow"
    private static let staleVehicleOpacity: Double = 0.62
    private static let attentionFramesPerSecond = 15
    private static let attentionCycleDuration: CFTimeInterval = 1.6
    private static let vehicleBadgeDiameter = 80.0
    private static let attentionRadiusReductionFactor = 1.5
    private static let attentionAdditionalRadiusScale = 0.85
    private static let attentionMinimumRadius = vehicleBadgeDiameter / 2 * 1.15 / attentionRadiusReductionFactor * attentionAdditionalRadiusScale
    private static let attentionMaximumRadius = vehicleBadgeDiameter / 2 * 2.0 / attentionRadiusReductionFactor * attentionAdditionalRadiusScale
    private static let attentionMinimumSizeOpacity = 0.50
    private static let attentionMaximumSizeOpacity = 0.10
}

private struct RenderCoordinate: Equatable {
    let latitude: Double
    let longitude: Double

    init(_ point: GeoPoint) {
        latitude = point.latitude
        longitude = point.longitude
    }
}

private struct StopRenderInput: Equatable {
    let kind: String
    let id: String
    let position: RenderCoordinate
    let accessibilityLabel: String
    let isSelected: Bool
    let pinImageId: String
    let pinScale: Float
    let dotPosition: RenderCoordinate?
    let dotColor: Int64?
    let count: Int32?
}

private struct UserLocationRenderInput: Equatable {
    let position: RenderCoordinate
    let accuracyMeters: Double
    let precision: String
}

private struct AppliedCamera {
    let latitude: Double
    let longitude: Double
    let zoom: Double
    let bottomOcclusionFraction: Double
}

private struct VehicleBadgeStyle: Hashable {
    let label: String
    let backgroundArgb: Int64
    let textArgb: Int64
    let stale: Bool

    var sortKey: String {
        "\(label)|\(backgroundArgb)|\(textArgb)|\(stale)"
    }

    func image(directional: Bool = true) -> UIImage {
        var font = UIFont.boldSystemFont(ofSize: 28)
        let maximumTextWidth: CGFloat = 48
        let initialTextWidth = (label as NSString).size(withAttributes: [.font: font]).width
        if initialTextWidth > maximumTextWidth {
            font = UIFont.boldSystemFont(ofSize: max(11, font.pointSize * maximumTextWidth / initialTextWidth))
        }
        let textAttributes: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: UIColor(argb: textArgb),
        ]
        let textSize = (label as NSString).size(withAttributes: textAttributes)
        // These 112-unit coordinates match Android's bitmap artwork, not UIKit points.
        // Keep the on-map canvas compact at 40 points; the renderer supplies Retina pixels.
        // Rendering the design directly at 112 points makes iOS buses several times too large.
        let drawingSize = CGSize(width: 112, height: 112)
        let displaySize = CGSize(width: 40, height: 40)
        return UIGraphicsImageRenderer(size: displaySize).image { context in
            context.cgContext.scaleBy(
                x: displaySize.width / drawingSize.width,
                y: displaySize.height / drawingSize.height
            )
            let bodyRect = CGRect(x: 27, y: 12, width: 58, height: 86)
            let bodyPath = UIBezierPath(roundedRect: bodyRect, cornerRadius: 15)
            UIColor.black.withAlphaComponent(0.25).setFill()
            UIBezierPath(roundedRect: bodyRect.offsetBy(dx: 3, dy: 3), cornerRadius: 15).fill()
            UIColor(argb: backgroundArgb).setFill()
            bodyPath.fill()
            UIColor.white.setStroke()
            let border = UIBezierPath(roundedRect: bodyRect, cornerRadius: 15)
            border.lineWidth = 3
            border.stroke()

            if directional {
                UIColor(red: 0.15, green: 0.20, blue: 0.25, alpha: 0.70).setFill()
                UIBezierPath(roundedRect: CGRect(x: 34, y: 20, width: 44, height: 16), cornerRadius: 4).fill()
                UIBezierPath(roundedRect: CGRect(x: 34, y: 82, width: 44, height: 9), cornerRadius: 4).fill()
                UIColor(red: 1, green: 0.88, blue: 0.51, alpha: 1).setFill()
                UIBezierPath(ovalIn: CGRect(x: 33.5, y: 13.5, width: 5, height: 5)).fill()
                UIBezierPath(ovalIn: CGRect(x: 73.5, y: 13.5, width: 5, height: 5)).fill()
            }

            let textRect = CGRect(
                x: 0,
                y: 58 - textSize.height / 2,
                width: drawingSize.width,
                height: textSize.height
            )
            var centeredTextAttributes = textAttributes
            centeredTextAttributes[.paragraphStyle] = centeredParagraphStyle
            (label as NSString).draw(in: textRect, withAttributes: centeredTextAttributes)
            if stale {
                // Two diagonal strokes remain recognisable even when colour and opacity are unavailable.
                bodyPath.addClip()
                let cue = UIBezierPath()
                cue.move(to: CGPoint(x: 27, y: 90))
                cue.addLine(to: CGPoint(x: 85, y: 20))
                cue.move(to: CGPoint(x: 49, y: 98))
                cue.addLine(to: CGPoint(x: 85, y: 42))
                UIColor(argb: textArgb).withAlphaComponent(0.7).setStroke()
                cue.lineWidth = 4
                cue.stroke()
            }
        }
    }
}

private struct VehicleBadgeRenderInput: Equatable {
    let styles: [VehicleBadgeStyle]
    let needsOverflow: Bool
}

private let centeredParagraphStyle: NSParagraphStyle = {
    let style = NSMutableParagraphStyle()
    style.alignment = .center
    return style
}()

private func nativeBadgeLabel(_ value: String) -> String {
    // Common presentation already removes control/provider punctuation before this native boundary.
    let label = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return String(label.prefix(8)).isEmpty ? "?" : String(label.prefix(8))
}

private func mapColor(_ argb: Int64) -> String {
    String(format: "#%06llX", UInt64(argb) & 0x00FF_FFFF)
}

extension UIColor {
    convenience init(argb: Int64) {
        self.init(
            red: CGFloat((argb >> 16) & 0xFF) / 255,
            green: CGFloat((argb >> 8) & 0xFF) / 255,
            blue: CGFloat(argb & 0xFF) / 255,
            alpha: CGFloat((argb >> 24) & 0xFF) / 255
        )
    }
}

/** The common overlay supplies localized textual state if the bundled style cannot load. */
private final class LocalMapUnavailableView: UIView {
    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = UIColor(red: 231.0 / 255.0, green: 241.0 / 255.0, blue: 235.0 / 255.0, alpha: 1)
        isAccessibilityElement = false
    }

    required init?(coder: NSCoder) {
        nil
    }
}
