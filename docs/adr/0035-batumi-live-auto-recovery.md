# ADR 0035: Automatic recovery for Batumi live data

Status: Accepted (2026-12-05)

## Context

After repeated schema failures in Batumi's continuous live worker, the BFF
durably blocks positions and arrival estimates. The worker stops reading the
live sources when both capabilities are gated. In December 2026, this left Batumi
without live data after BatBus recovered, until an operator acknowledged the
latches in Render.

## Decision

While Batumi has a schema latch on positions or arrivals that its current
operator document still allows, BFF attempts recovery after ten minutes and
then every ten minutes. Each attempt uses the existing city-wide BatBus request
and the same catalog, payload, and ETA workload validation as normal ingestion.
Two consecutive checks must produce valid snapshots. Each must carry a numeric
BatBus update time no more than 15 seconds old at receipt, and the second update
time must be newer. A valid empty snapshot is allowed when there is no bus
service.

Capability control rechecks the current generation and operator document before
durably clearing the eligible Batumi latches together. A newer generation
invalidates the pair and starts a new ten-minute period if recovery is still
eligible. A manual city or capability disable remains in effect. The operator
document and other cities' latches retain their existing behavior. Once the
clear is persisted, BFF records `batumi_live_recovered` and the live worker
resumes its ordinary publication cadence.

## Consequences

A transient feed failure can recover without a Render session. Each attempt
uses one BatBus request and shares the existing catalog cache. A missing
catalog can trigger its normal ThetaMaps catalog refresh. A rejected or repeated
snapshot leaves the latches in place for the next attempt. If updating durable
state fails, the active latch stays in effect. Operators can still use an explicit
acknowledgement for immediate recovery.

## Alternatives

Render scheduling would split capability ownership and require an external
job to write the operator document. Reopening on HTTP success alone would admit
cached or malformed snapshots. The BFF already owns both validation and durable
capability state.

## Verification

Virtual-time tests cover the ten-minute cadence, two-snapshot confirmation,
failed and repeated snapshots, and cancellation when a capability is manually
disabled. Provider tests cover update time freshness and payload validation.
Capability-control tests cover persistence across restart, a concurrent
operator revision, and isolation from unrelated latches.
