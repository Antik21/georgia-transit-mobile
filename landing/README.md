# Geo Transit landing page

Geo Transit’s static landing page covers Batumi, Kutaisi, Zugdidi and Borjomi. New visitors see English by
default. The selector saves the chosen language and opens its shareable page. Existing `?lang=`
links are supported. English, Georgian, Russian, Simplified Chinese, French, German and Thai are
available across the site. The home page and Batumi guides are also available in Arabic and
Ukrainian. From those versions, other city guides and the privacy policy link to English. Light
and dark themes follow the system until changed with the header button.

## Run locally

```sh
python3 -m http.server 4180 --directory landing
```

Then open `http://127.0.0.1:4180/`. Any static file server works; there is nothing to build.

## Store and bot links

The Android button links to the production Google Play listing for `com.antik.geotransit`.
The listing URL and its encoded install referrer both identify the website as
`utm_source=geotransit_website` with `utm_campaign=android_install`. The button becomes a
public installation path when the listing is published. The Android, web and Telegram links
are in [index.html](index.html). Set the iOS URL in [main.js](main.js) after publication.

## Privacy Policy

The footer button opens [privacy.html](privacy.html) in the selected language. The direct policy
URL defaults to English and can be used in store listings after the site is deployed.

## Analytics

The home and city pages send page views, language changes, and clicks on app links after the visitor
allows analytics. The footer opens analytics settings. Render forwards the same-origin
`POST /v1/analytics` requests to Transit BFF, which holds the Amplitude ingestion key.
For local browser tests, intercept this endpoint when using a static preview server.

## Search indexing

The localized landing, city, route and privacy pages, `robots.txt`, and `sitemap.xml` are generated alongside the
English landing page so Render can serve them as static files. City copy lives in
[`tools/landing-city-copy.mjs`](../tools/landing-city-copy.mjs). Every Batumi line has a Russian page
from [`tools/batumi-route-pages.mjs`](../tools/batumi-route-pages.mjs); lines 10 and 16 are available in
all languages. Intervals come only from the municipal route annexes. Sitemap dates are kept in
[`tools/landing-revisions.json`](../tools/landing-revisions.json) and change with the page. After editing page copy or the
landing HTML, run `node tools/build-landing-seo.mjs` from the repository root with Node.js 22 or
later. Run it with `--check` to verify the checked-in output.

The Borjomi guide and five route pages use the BFF ordered-stop CSV and localized names. Its route diagram connects stop coordinates in travel order.

## Screenshots

`assets/screens/mobile-*.webp` are captures of the English Android and iOS apps using production
Batumi data. The light and dark live map, stop arrivals and route list were captured on Android.
The selected routes on the map and the journey planner were captured on iOS. Screens are encoded
at 900 px wide with their device proportions. CSS supplies the device frames.

The city guides also show the Kutaisi timetable on Android and the Zugdidi route map on iOS.

## Hosting

Published by the `antik21-georgia-transit-landing` static site in [render.yaml](../render.yaml):
Render publishes the entire `landing/` folder after CI passes on `main`, including when
the latest merge only changes other directories. This picks up landing changes from earlier
merges whose CI runs were cancelled. The default address is
`https://antik21-georgia-transit-landing.onrender.com`.
