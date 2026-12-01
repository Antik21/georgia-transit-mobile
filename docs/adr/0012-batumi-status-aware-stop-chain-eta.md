# ADR 0012: Status-aware Batumi stop-chain ETA

Status: Accepted (2026-09-14)

Production classification was superseded by
[ADR 0013](0013-batumi-theta-production-approval.md) on 2026-09-15. Approximate, non-official ETA
is now approved for production under the safety bounds defined here.

## Context

The first Batumi ETA implementation inferred direction and speed from three GPS observations. Live
responses arrive at fractional five-second intervals, but whole-second duration arithmetic and hard
movement thresholds could reject every nearby bus. A stopped bus disappeared from predictions, and
a bus within 15 metres of a stop on a loop was treated as one complete circuit away. The provider's
`Status` direction/route-part field was validated but discarded.

The product also requires explicit passenger dwell: every intermediate stop contributes 40 seconds.
An effective speed that already includes dwell cannot be combined with that rule without counting
stops twice.

## Decision

Build each Batumi route as one cyclic stop chain sorted by numeric `Status`, then `Order`. Preserve
the live bus `Status` inside the provider boundary and project its GPS point only onto stop-chain
segments whose endpoints have that status. The published route shape remains an independent
150-metre GPS corridor check.

The boards and live journey planner check the local forward stop-chain heading against observed GPS
movement. An angular disagreement of at least 120 degrees excludes that segment. A compatible
same-status segment may resolve neighboring lanes within 20 metres of the closest match. Without a
heading, a fix more than 40 metres from the matched segment is inconclusive when an opposing branch
is comparably close. Both cases retain the map position. A direction conflict removes an earlier ETA
immediately, bypassing the single missing-snapshot grace period.

ETA uses the route's stable moving-speed profile, with a 25.1 km/h
fallback for unknown routes, plus 40 seconds for every intermediate stop. The target stop is not a
dwell stop. A bus up to 150 metres beyond the target is treated as arriving now; only a target more
than 150 metres behind can wrap to the next circuit. With observed movement on a non-circular line,
only upcoming stops on the current pass are eligible. A subsequent return trip requires new evidence. Passenger ETA is rounded to a whole minute with a
minimum of one minute.

The optional normalized `vehicleId` is included in an arrival so a client can associate a prediction
with a map marker without exposing the raw upstream vehicle name. The city-wide feed applies its
one-generation candidate continuity rule before atomically publishing the route boards.

## Consequences

- ETA is available from the first unambiguous city snapshot; there is no movement-sample warm-up.
- A bus dwelling at a stop remains a valid arrival candidate.
- Parallel or crossing route branches no longer override the bus's upstream route part.
- Dwell cost is explicit and testable rather than hidden in a short GPS-derived speed window.
- The embedded moving-speed table must be reviewed when BatBus changes its route set or calibration.
- Production use is governed by ADR 0013; ETA remains explicitly approximate and non-official.

## Alternatives

- **Keep instantaneous GPS speed:** rejected because dwell, polling jitter, and GPS noise remove the
  nearest bus from the board.
- **Use effective speed plus explicit dwell per stop:** rejected because the effective profile already
  includes stop delays and would double-count dwell.
- **Ignore `Status` and infer direction geometrically:** rejected because crossing and parallel route
  branches are ambiguous.

## Verification

Regression tests cover status ordering and preservation, a route-10-like 350-metre next stop,
40-second intermediate dwell, a stopped bus, the 150-metre passed-stop tolerance, and global-feed
candidate continuity. Run:

```text
./gradlew spotlessCheck :transitBff:check :shared:testAndroidHostTest :androidApp:assembleSandbox
```
