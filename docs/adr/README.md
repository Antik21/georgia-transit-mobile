# Architecture decision records

Create an ADR for changes to layer direction, core frameworks, persisted formats, provider/privacy boundaries, map SDK/tile infrastructure, or a platform workaround that changes shared behavior. Copy `template.md`, use the next number, and record context, decision, consequences, alternatives, and verification.

The server/provider boundary is recorded in [ADR 0003](0003-transit-bff-runtime-and-provider-boundary.md).
The runtime capability control-plane is recorded in
[ADR 0004](0004-runtime-capability-control-plane.md).
The mobile BFF client and bounded offline catalog cache are recorded in
[ADR 0005](0005-mobile-transit-bff-client-and-offline-catalog-cache.md).
The controlled Transitous fallback, attribution, and capability contract are
recorded in [ADR 0006](0006-transitous-best-effort-fallback.md).
Privacy-safe BFF observability, circuit protection, synthetic probes, and the
durable schema-drift capability interlock are recorded in
[ADR 0007](0007-bff-observability-and-schema-safety.md).
The additive direct-walking API, local fallback, and coordinate privacy
boundary are recorded in [ADR 0008](0008-direct-walking-estimate-privacy-boundary.md).
The route-selection draft, bounded city-scoped snapshot migration, and cancel contract are
recorded in [ADR 0009](0009-route-selection-draft-and-city-scoped-persistence.md).
The on-demand route arrival board and its idle worker lifecycle are recorded in
[ADR 0010](0010-demand-driven-route-arrival-workers.md).
The continuous bulk Batumi feed that supersedes route polling in the configured runtime is recorded
in [ADR 0011](0011-batumi-continuous-city-feed.md).
The status-aware stop-chain projection, stable moving-speed ETA, and explicit dwell policy are
recorded in [ADR 0012](0012-batumi-status-aware-stop-chain-eta.md).
The explicit operator approval, production classification, activation gates, and operational
bounds for the Batumi Theta catalog and BatBus live feed are recorded in
[ADR 0013](0013-batumi-theta-production-approval.md).
The CI-gated Render Docker deployment and persistent capability-control storage are recorded in
[ADR 0014](0014-render-production-deployment.md).
The removal of the mobile walking-estimate experience while preserving the BFF's privacy-safe
operation is recorded in [ADR 0016](0016-remove-mobile-walking-estimate.md).
The BFF-owned deterministic route color and accessible text-color contract is recorded in
[ADR 0017](0017-bff-owned-stable-route-colors.md).
The Map presentation MVI ownership decision is recorded in
[ADR 0018](0018-map-presentation-mvi.md).
The source-set and typed interoperability boundaries for the browser preparation stage are recorded in
[ADR 0019](0019-browser-ready-shared-client.md).
The Telegram Mini App shell, map renderer and same-origin BFF contract are recorded in
[ADR 0020](0020-telegram-mini-app-web-client.md).
Hosting the web client as a Render static site fed by CI is recorded in
[ADR 0021](0021-telegram-web-hosting.md).
The BFF-derived Batumi journey planner and its additive plan contract are recorded in
[ADR 0022](0022-batumi-in-house-journey-planner.md).
The journey endpoint model (current location or arbitrary A/B points) and the planning
coordinate privacy boundary are recorded in
[ADR 0023](0023-journey-endpoints-and-coordinate-boundary.md).
The opt-in, ODbL-licensed Kutaisi stop catalog and bounded basemap source are recorded in
[ADR 0024](0024-kutaisi-osm-stop-catalog.md).
The Batumi stop-name directory and app locale contract are recorded in
[ADR 0025](0025-batumi-stop-name-directory.md).
The authorized AZRY adapter, date-based timetable contract and city capability gates are recorded
in [ADR 0026](0026-kutaisi-azry-transit-feed.md).
The automatic ThetaMaps fallback for Batumi live positions is recorded in
[ADR 0027](0027-batumi-theta-live-failover.md).
The Kutaisi planning graph and compatibility for journeys without times are recorded in
[ADR 0028](0028-kutaisi-untimed-journeys.md).
Native crash reporting and its telemetry boundary are recorded in
[ADR 0029](0029-native-crash-reporting.md).
Selected-city analytics and handled failure diagnostics are recorded in
[ADR 0030](0030-selected-city-and-handled-failure-telemetry.md).
Product analytics, the session rules, and Amplitude delivery are recorded in
[ADR 0031](0031-product-analytics-via-bff.md).
The localized Natural-inspired vector basemap are recorded in
[ADR 0032](0032-localized-vector-basemap.md).
Direct mobile product analytics with a shared event catalog are recorded in
[ADR 0033](0033-native-amplitude.md).
Stop timetable sources and server storage are recorded in
[ADR 0034](0034-stop-timetables.md).
Automatic recovery for Batumi live data is recorded in
[ADR 0035](0035-batumi-live-auto-recovery.md).
