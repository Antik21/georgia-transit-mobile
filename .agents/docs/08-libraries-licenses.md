# Libraries and licenses

`gradle/libs.versions.toml` is the only dependency/version declaration point. Approved families are Compose/Material, Navigation 3/lifecycle, Koin, Orbit, coroutines/serialization/datetime/immutable collections, and Ktor client engines.

Before adding/upgrading, confirm no existing API fits; check KMP targets/minimum OS, compatibility, maintenance, transitive graph, license/notices, and production cost; then compile both targets. Parallel libraries for the same concern require an ADR.

MapLibre Native is the approved renderer. [ADR 0032](../../docs/adr/0032-localized-vector-basemap.md)
approves OpenFreeMap vector tiles through the BFF for interactive use with localized labels, visible
attribution, an identifiable User-Agent, bounded caching, and best-effort availability. Any
replacement provider requires a review of cost, quota, attribution, privacy, and production rights.

## Native crash reporting

Firebase Crashlytics (Apache 2.0) is approved for the Android and iOS application
targets. Keep Android versions in the Gradle catalog and the iOS version pinned
in Xcode's Swift package settings. See [ADR 0029](../../docs/adr/0029-native-crash-reporting.md)
for the supported toolchain, data sent to Firebase, and production pricing.

## Native product analytics

Amplitude Android Kotlin 1.36.0 and Amplitude Swift 1.20.1 are MIT-licensed. The
Analytics SDKs support the existing Android and iOS targets and the free
Amplitude plan. See [ADR 0033](../../docs/adr/0033-native-amplitude.md) for the
approved event categories, data controls, and dependency sources.

Android uses Google's Play Install Referrer 2.2 to read the campaign from the local Play Store
service. The library supports the app's minimum SDK, has no transitive dependencies and adds no
per-event fee. Google distributes it under the Android SDK License. The adapter sends the
source category to the existing Amplitude project.
[Android guide](https://developer.android.com/google/play/installreferrer/library) ·
[Published license and dependency metadata](https://dl.google.com/dl/android/maven2/com/android/installreferrer/installreferrer/2.2/installreferrer-2.2.pom)

## Kotlin/JS time zones

The shared JavaScript target uses `@js-joda/timezone` (BSD-3-Clause) to load IANA
rules into the `@js-joda/core` runtime that Kotlinx Datetime already uses.
The timezone package version is pinned in the Gradle catalog and must remain
compatible with the core version selected by Kotlinx Datetime.

## Web client (`webApp`)

`webApp/package.json` and its lockfile are the only npm declaration point, scoped to the browser
client from [ADR 0020](../../docs/adr/0020-telegram-mini-app-web-client.md). Shared behaviour still
comes from `:shared` through Kotlin/JS; npm packages may not add a second state, networking, or
navigation stack. Versions are pinned exactly and upgraded under the same review as above.

| package | role | license |
| --- | --- | --- |
| `maplibre-gl` | browser map renderer (counterpart of MapLibre Native) | BSD-3-Clause |
| `vite` | dev server and bundler (dev only) | MIT |
| `typescript` | type checking (dev only) | Apache-2.0 |

Telegram's WebApp script is loaded from `telegram.org` as the platform requires; it is not
bundled or redistributed, and its use is governed by the Telegram Bot Platform terms. The client
reads no Telegram identity data.

## Landing site (`landing`)

The landing page is plain static HTML, CSS and JavaScript with no npm dependencies and no
analytics or tracking. It loads two fonts from Google Fonts at runtime; both are free for
commercial use and are not redistributed in the repository.

| asset | role | license |
| --- | --- | --- |
| Inter | Latin and Cyrillic text, matching the web client's font stack | SIL Open Font License 1.1 |
| Noto Sans Georgian | Georgian text | SIL Open Font License 1.1 |

Screenshots are captured from the app and show OpenStreetMap data, credited in the page footer.
