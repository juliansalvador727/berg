# web

Vite + TypeScript + MapLibre GL + deck.gl + DuckDB WASM. Deployed on Cloudflare Pages at
`https://berg-rail-observer.pages.dev`. The oversized DuckDB WASM modules live in R2; the
version contract is `duckdb-runtime.json`. No framework — add one only if the UI grows to need it.

## Run

```sh
npm install
npm run dev -- --host localhost --port 5173
```

Open <http://localhost:5173>. The production R2 CORS policy permits that exact origin. Do not use
`127.0.0.1` or another port unless you first intentionally add that origin to the bucket policy.

Point it at data with `VITE_DATA_BASE_URL` (defaults to the production R2 origin):

```sh
VITE_DATA_BASE_URL=http://localhost:8787 npm run dev
```

For a production-build smoke test:

```sh
npm run build
npm run preview -- --host localhost --port 5173
```

## Browser tests

The Playwright suite uses Chromium against the published R2 archive. It covers startup and clock
movement, pause/resume and speed changes, service, delay, and country filters, historical navigation, train
search, route spectating, direct train-arrow clicks, station boards, and the station/unspectate
regression, share links, and the popular-replays list. The map interaction assertions use coordinates reported by an E2E-only hook and still
perform real pointer clicks on the deck.gl canvas; the hook is absent from normal builds.

```sh
npx playwright install chromium
npm run test:e2e
```

Use `npm run test:e2e:ui` for Playwright's interactive runner. R2 CORS permits the suite's exact
`http://localhost:5173` origin. CI installs Chromium, runs the suite after the production build,
and retains screenshots and the HTML report on failure, plus a trace from the CI retry.

Deploy the already-built `dist/` directory using the free Pages domain configured in
`wrangler.jsonc`:

```sh
npx wrangler pages deploy --branch main
```

The checked-in default and the repository's `.env.local` both point at the published R2 dataset.

## Share links

`src/replay.ts` reads and writes them. The address bar follows the spectated train; the link
buttons copy the exact moment as well.

```
?train=it/2026-06-10/FR+9584&t=2026-06-10T10:00:00Z   a train, from that moment
?t=2026-06-10T10:00:00Z&at=47.3780/8.5400/11.0        a moment and a map view (lat/lon/zoom)
```

Trains are named by trip id, not `journey_id`: journey ids are ranks inside one day file, so
rebuilding a day can renumber them.

## Popular replays

The one piece of server code: `functions/api/popular.ts`, a Pages Function that counts followed
trains in Redis (Upstash; the client is `lib/redis.ts`). The map does not depend on it. Without Redis it
answers 503 and the search palette shows only the hand-picked trains in `src/popular.ts`.

- Following a train for 20 real seconds sends one count. A visitor counts once per train per UTC
  day, and may send 30 an hour.
- Each UTC day is a sorted set, `popular:day:<day>`, kept eight days. The list is the top ten over
  the last seven.
- Visitors are told apart by a keyed hash of their IP address, which expires within a day. The
  address itself is never stored.
- Counts are only as honest as their senders. What a client may submit is limited to what a train
  can be called, because other visitors see it.

Setup, once: create a Redis database at Upstash, add its REST URL and its standard (not read-only)
token to the Pages project as the secrets `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`,
then deploy. Pages applies secrets at the next deployment, and `wrangler pages deploy` must run
from this directory to pick up `functions/`.

`npm run dev` has no functions. To run them locally, put the two values in `web/.env`
(ignored by git; a `.dev.vars` file would be read instead of it) and serve a build. That counts into
whichever database the file names:

```sh
npm run build
npx wrangler pages dev dist --ip localhost --port 5173
```

`npm run test:unit` covers the links and the endpoint, against a stand-in for Redis.

## About and privacy

`about.html` is a second, static page, linked from the wordmark and the map-layers panel. Its source
list comes from `catalog.json`. Its privacy section describes what the site does, so a change to
`functions/api/popular.ts`, to a third-party host, or to Cloudflare's settings needs a change there
too. Two of the hosts it names do not appear in `src/`: Cloudflare injects Web Analytics into the
deployed page, and DuckDB fetches its Parquet extension from `extensions.duckdb.org`.

## Threading

- **Worker** (`src/worker/`): DuckDB WASM, day-file prefetch, all SQL. Never the main thread — a
  cold range request is hundreds of milliseconds and would drop frames.
- **Main** (`src/main.ts`): MapLibre, deck.gl, clock, controls.

## The two ideas that matter

**The clock advances on wall-clock delta, never frame count** (`src/clock.ts`). This is what makes
8x smooth and speed changes not lurch.

**Every leg in flight at T departed in `[T - max_leg_duration, T]`.** The pipeline guarantees it by
splitting long legs, so a cold scrub touches about two row groups instead of scanning the day.
`max_leg_duration` comes from `manifest.json` — never hardcode it.

Scrub precision is free: a position is a lerp along a polyline at `simTime`, so h:mm:ss resolution
costs nothing regardless of how coarse the files are.

## Current product gaps

The train-observer foundation is implemented: automatic 600× playback with a speed control,
Ctrl/Cmd+K date/train search, journey spectating, a startup progress bar, a map-layers panel
(trains/tracks/stations, countries, service families), a trains-running chart, clickable observed
station boards, a dark city-labelled vector map, hillshade, and an observed-route track overlay. The public product is not finished:

- complete the human browser smoke checklist in `../current_state.md`;
- create/license generic service-family GLBs and render them at close zoom;
- build complete semantic rail PMTiles with tunnel/bridge attributes;
- self-host the production basemap and terrain rather than relying on hosted map sources;
- make archive gaps explicit in the command-palette date experience;
- measure cold-load and playback/query performance before investing in a custom GPU layer.

See [`../docs/product-roadmap.md`](../docs/product-roadmap.md) for the asset and data contracts.
