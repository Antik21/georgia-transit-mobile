# Batumi production adapter: Theta catalog and BatBus live feed

The product operator approved this integration for production on 2026-09-15; the decision and its
operational bounds are recorded in [ADR 0013](../adr/0013-batumi-theta-production-approval.md).
The adapter remains disabled by default and is published as
`PRODUCTION_READY`/`REVIEWED_ADAPTER` only after explicit operator activation. The production
approval covers exactly two fixed HTTPS origins: the Theta catalog at
`https://thetamaps.site:54321/api` and the hard-coded BatBus live feed at
`https://batbus.app/api/getAllBuses`. Their schema validation, bounded polling, capability kill
switches, and non-official ETA semantics remain part of the production safety envelope.

The BFF is the only caller of either upstream. Mobile receives normalized routes, stops, encoded
shapes, live positions, and (where reliable) normalized approximate arrivals; it never sees a Theta
URL, DTO, BatBus URL, raw ID, or upstream `Name`. The Theta catalog is validated atomically before
publication, refreshed at most once every ten minutes while healthy, and kept as an in-memory LKG
for seven days. After a failed catalog refresh, retries use a twenty-second cooldown. The cache is
lost on process restart.

When the operator activates the adapter, the application-composed adapter makes one sequential
request to the fixed BatBus `getAllBuses` endpoint every five seconds for the whole city while
`vehiclePositions` or `arrivals` is enabled. A complete
validated generation atomically replaces the prior snapshot and feeds vehicles plus every stop and
route arrival board. Failed refreshes retain the prior normalized generation: it becomes stale after
15 seconds and unavailable after 60 seconds. Runtime capability control gates the poller, so
disabling both Batumi vehicle positions and arrivals stops live-feed upstream egress. The worker
uses ThetaMaps live positions after three minutes of unsuccessful BatBus refreshes. It surveys
the entire catalog with at most four concurrent route requests and publishes the generation after
all routes return valid arrays. Empty arrays are valid. The worker probes BatBus first on every
iteration and returns to it when a valid bulk generation arrives. The same age limits apply to
both sources. Transition logs use `batumi_live_source_changed`. The feed omits upstream payloads
from logs and cache. Upstream `Name` becomes a short-lived namespaced vehicle ID.
[Failover decision and loopback test](../adr/0027-batumi-theta-live-failover.md)

When repeated schema errors latch an operator-enabled live capability, the BFF
checks BatBus every ten minutes. Recovery requires two validated snapshots
from successive checks with fresh, advancing BatBus update times. BFF clears only
the eligible Batumi latches and logs `capability_control event=batumi_live_recovered`.
Operator-disabled features stay disabled.
[Automatic recovery decision](../adr/0035-batumi-live-auto-recovery.md)

`officialArrivals` remains false. `arrivals=true` means only that the BFF can sometimes supply a
`CLIENT_ESTIMATE`; empty arrival lists are expected whenever status projection is unavailable.
There is no schedule, official ETA, public vehicle number, timestamp, bearing, or
next-stop claim in the upstream data.

The route board endpoint `GET /v1/cities/batumi/routes/{routeId}/arrivals?limitPerStop=N` reads the
already calculated city generation. Opening a route does not start an upstream request. The common
worker and its last-known-good snapshot are process-local and are cancelled during BFF shutdown.

### Approximate ETA policy

The BFF builds a cyclic stop chain ordered by `Status + Order`, preserves the live bus `Status`, and
projects GPS only onto segments for that route part. The published route shape independently bounds
GPS to a 150 m corridor. GPS supplies position and a movement heading: the estimator uses a stable per-route
moving-speed profile with a 25.1 km/h fallback. Intermediate stops add 40 seconds each; the target
stop is excluded. A bus up to 150 m beyond a stop is treated as arriving, while a target farther
behind can wrap to the next cycle. On non-circular routes with a GPS heading, boards and live trip
plans only use stops ahead on the current route part (with the same 150 m tolerance). Opposing motion
or an ambiguous fix between opposite branches suppresses the affected ETA immediately. Estimates over 45 minutes, an invalid status/projection, or stale
data are omitted. Every qualifying vehicle is returned, so duplicate route labels are expected. A
vehicle survives one missing live snapshot, then is removed unless it is reconfirmed. `expectedAt`
and whole-minute `expectedInMinutes` agree, and the app labels the source “approximately” in RU/EN/KA.

Theta `Status` is bounded and used only as provider-scoped route-part evidence. It does not become a
passenger direction, destination, or route label. The current catalog exposes one neutral technical
direction.
This intentionally conservative policy is the approved production ETA behavior. It must remain
labelled approximate and must never be represented as an official arrival.

### Passenger route names

The route list and route details use the bundled
[`route-names.json`](../../transitBff/src/main/resources/transit/batumi/route-names.json)
for the 28 lines present in the Batumi catalog on 2026-11-22. The file stores passenger-facing
labels in all nine app languages, keyed by the public route ID and guarded by the published
route number. When the provider adds or renumbers a line, its catalog name is used until a
reviewed entry matches. The labels describe the whole line. Circular lines name a landmark or
street on their outbound leg to distinguish the two loops.

The endpoints come from the [municipal M3 route annex](https://matsne.gov.ge/ka/document/view/6300573)
and [M2 route annex](https://matsne.gov.ge/ka/document/view/6766939), checked against the
[published BFF route stop lists](https://antik21-georgia-transit-bff.onrender.com/v1/cities/batumi/routes?locale=ka).
Where published routes differ from the annexes, use the current service. The route pages for
[9](https://wikiroutes.info/en/batumi?routes=49263) and [12](https://wikiroutes.info/en/batumi?routes=49261)
confirm Ivane Meskhi Street and Makho Bridge. The BFF stop lists confirm the current ends of
6 (Buknari), 13 (Cable Car), 16 (Batumi Bus Station), 33 (Lazi Street), 35 (Batumi Bus Station),
and 37 (Sulfur Baths). The [10A route page](https://wikiroutes.info/en/batumi?routes=154430)
confirms the Sakhalvasho destination listed in the M3 annex.

### Journey planning (ADR 0022)

`POST /v1/cities/batumi/journeys/plan` runs the in-house planner on the BFF. Each validated catalog
publication atomically rebuilds an immutable graph: one pattern per route `Status` block, or one
doubled lap for a `RouteIsCircle` route, with shape slices and 600 m walking neighbours. Planning
reads only that graph and the latest city-wide live snapshot and makes no upstream request. Waits
use the ETA model above for live buses within 45 minutes and otherwise a headway estimate from the
active vehicle count. The intrinsic `tripPlanning` capability is reported in `/v1/cities` only
while a catalog younger than seven days is published and the live snapshot is at most 60 seconds
old. The checked-in capability-control example keeps `tripPlanning=false`; enabling it is a
separate operator decision. Legacy `GET /journeys` always returns `501` for Batumi.

For a production run, copy the checked-in example into a private operator-owned capability-control
path (do not run against the checked-in file directly), create its paired state directory with the
permissions required by the capability-control runbook, then run:

```text
BFF_MODE=production BFF_FIXTURES_ENABLED=false \
BATUMI_THETA_ENABLED=true \
BATUMI_THETA_OPERATOR_ACKNOWLEDGEMENT=I_APPROVE_THETA_PRODUCTION_USE \
BFF_SCHEMA_INTERLOCK_ENABLED=true \
BFF_CAPABILITY_CONTROL_PATH=/private/batumi/capabilities.json \
BFF_CAPABILITY_CONTROL_STATE_DIR=/private/batumi/state \
./gradlew :transitBff:run
```

Despite its historical `THETA` name, `BATUMI_THETA_OPERATOR_ACKNOWLEDGEMENT` and the
`I_APPROVE_THETA_PRODUCTION_USE` token acknowledge production traffic to both the fixed Theta
catalog origin and the hard-coded BatBus live origin. Neither origin currently requires a
credential. The acknowledgement does not approve a configurable BatBus URL or any other origin.

Copy `transitBff/batumi-theta-capability-control.example.json` into that private control path with
the ownership/mode requirements in the capability-control runbook. The operator can separately
disable `vehiclePositions` or `arrivals` immediately. Repeated malformed ThetaMaps live generations
also latch the corresponding schema-drift interlock. Keep the production service at one
instance until an aggregate request budget or single-feed-owner design is approved. Verify one
catalog-backed routes, nearby-stops, shape, vehicle, and arrivals request without adding a live
upstream request to CI or logging an upstream payload.

For a complete emergency stop, publish a new capability-control revision with Batumi
`enabled=false`. That removes the city from the effective snapshot, stops the continuous live feed,
and prevents passenger requests from reaching the catalog adapter.

On Render, the capability document and writable durable state directory need a process-owned
persistent mount with the exact POSIX modes required by the capability-control runbook. A Render
environment secret or secret file alone does not replace the writable state directory. Keep the
service at one instance and verify the mount initialization before enabling automatic deploys.

To enable the OpenFreeMap basemap in the same development process, set `BFF_MAP_ENABLED=true`
and `BFF_MAP_PUBLIC_BASE_URL` to the origin the client can reach. For an Android emulator use
`http://10.0.2.2:8080`. A physical Android device can use `http://127.0.0.1:8080` after
`adb reverse tcp:8080 tcp:8080`. The iOS Simulator uses `http://127.0.0.1:8080`.
The BFF puts this origin in the tile and glyph URLs, independent of the request's Host header.
See [ADR 0032](../adr/0032-localized-vector-basemap.md).
