# ADR 0034 — Stop timetables on the Transit BFF

The existing arrivals endpoint supplies Android, iOS and web. The server chooses the source, filters by stop and service date, and returns up to four scheduled calls per route. Clients render Georgia local time in the same route order as the stop header. The optional `headwayMinutes` field describes the published service interval.

Kutaisi uses the AZRY stop board and route timetables. Batumi uses its existing vehicle estimates first. Its municipal route intervals come from [annex 2 of resolution 48](https://www.matsne.gov.ge/ka/document/view/6300573). The route cards for all 28 catalog routes were checked against the municipal stop code and coordinates. The bundled mapping retains unique matches within 70 metres. A matched stop can supply a dated timetable from its public stop card. The municipal interval remains available when that card cannot be read.

[Zugdidi resolution 46](https://www.matsne.gov.ge/ka/document/view/7041301) describes municipal control points. The [Borjomi annex](https://www.matsne.gov.ge/ka/document/download/6137986/0/ge/pdf) lists service corridors. For stop-specific times the server uses the public Yandex stop IDs in those cities’ existing catalogs. The project owner confirmed permission to redistribute both the stops and timetables on 2026-12-04.

The BFF reads public stop cards from a fixed origin, with bounded concurrency, response size and timeout. It saves normalized dated records under `stop-timetables/<city>` in the existing server state directory. Fresh records are shared for five minutes. During a source outage a saved record can supply still-upcoming events for up to one day. Each frequency window must publish a beginning, end and interval before it can generate clock times. A bare interval is shown as an interval. Some public cards list only three discrete upcoming events. The server returns the published events in that case.

The effective `arrivals` capability controls these requests. For Borjomi and Zugdidi it must be enabled in the operator control document, while `officialArrivals` stays false.
