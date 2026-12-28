<div align="center">

# berg

**berg replays years of real train journeys across Europe on an animated map.**
**Pick any day and watch every train move along its track, coloured by how late it ran.**

[**Open the map →**](https://berg-rail-observer.pages.dev)

[![CI](https://github.com/juliansalvador727/berg/actions/workflows/ci.yml/badge.svg)](https://github.com/juliansalvador727/berg/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)
![DuckDB](https://img.shields.io/badge/DuckDB-FFF000?logo=duckdb&logoColor=black)
![Cloudflare](https://img.shields.io/badge/Cloudflare-F38020?logo=cloudflare&logoColor=white)

<img src="docs/images/hero.gif" alt="Trains across Switzerland, southern Germany and Austria during a morning rush hour, at 600 times normal speed" width="100%">

</div>

## What you can do

- ⏩ **Travel in time.** Jump to any day in the archive and play it at 1× to 600× speed.
- 🚆 **Follow a train.** Search for it or click it, and the map rides along, even across some borders.
- 🚉 **Open a station.** See what left, when, and where it stopped on the way.
- 🔗 **Share a moment.** Copy a link to an exact train and time, like [this one](https://berg-rail-observer.pages.dev/?train=ch/2026-06-10/ch:1:sjyid:100001:151-001&t=2026-06-10T09:51:00Z).
- 🔥 **See what's popular.** Browse the trains other visitors followed this week.

<img src="docs/images/follow.gif" alt="Following a EuroCity train into Zürich, with its route in red" width="100%">

| Seven countries at once | Station departures |
|---|---|
| <img src="docs/images/europe.png" alt="Trains running across central Europe and Great Britain on a weekday morning"> | <img src="docs/images/station-board.png" alt="Departures at Zürich Triemli station beside the map"> |

## Countries

The archive holds about 900 million station-to-station trips. Some countries record when a train really arrived, while others only publish a delay or a last prediction. berg labels which is which.

| | Country | From | To | Times |
|---|---|---|---|---|
| 🇨🇭 | Switzerland | Jan 2018 | updated monthly | Observed |
| 🇧🇪 | Belgium | Jan 2023 | Aug 2026 | Observed |
| 🇫🇮 | Finland | Jan 2023 | Aug 2026 | Observed |
| 🇬🇧 | Great Britain | Sep 2025 | Sep 2026 | Observed |
| 🇮🇹 | Italy | Feb 2023 | Sep 2026 | Schedule + reported delay |
| 🇳🇱 | Netherlands | Jan 2023 | Aug 2026 | Schedule + reported delay |
| 🇦🇹 | Austria | Dec 2025 | Sep 2026 | Schedule + estimated delay |
| 🇩🇪 | Germany | Nov 2025 | Aug 2026 | Last prediction |

## How it works

```mermaid
flowchart LR
  A[Railway open data] --> B[Python + DuckDB pipeline]
  B --> C[(Daily Parquet files<br>on Cloudflare R2)]
  C --> D[DuckDB in your browser]
  D --> E[MapLibre + deck.gl map]
```

There is no server behind the map. A pipeline turns each day of railway data into small files, and your browser downloads and queries only the days it needs. Tracks come from OpenStreetMap, so trains follow the real line between stations. The one exception is the popular list, which uses a small Cloudflare function and Redis, and the map works without it.

## Run it locally

You need Node.js 22 or newer. The data is already online, so there is nothing else to set up.

```sh
git clone https://github.com/juliansalvador727/berg.git
cd berg/web
npm install
npm run dev -- --host localhost --port 5173
```

Then open <http://localhost:5173>. Use that exact address, because the data server only accepts requests from it.

## Project layout

| Folder | What's inside |
|---|---|
| [`web/`](web/README.md) | The map: TypeScript, Vite, MapLibre, deck.gl and DuckDB WASM |
| [`pipeline/`](pipeline/README.md) | Turns railway archives into daily files: Python, Dagster and DuckDB |
| [`geometry/`](geometry/README.md) | Builds the track between each pair of stations from OpenStreetMap |
| [`infra/`](infra/README.md) | Storage, access rules and the monthly update |
| [`docs/`](docs) | Notes on each country's data and its quirks |

## Credits

berg is not affiliated with any railway. It exists thanks to open data from:

- **Switzerland:** [opentransportdata.swiss](https://opentransportdata.swiss)
- **Belgium:** [Infrabel](https://opendata.infrabel.be), CC0
- **Finland:** [Fintraffic / Digitraffic](https://www.digitraffic.fi), CC BY 4.0
- **Great Britain:** National Rail Enquiries (Darwin), OGL v2.0 as amended by NRE, archived by [ilovetrains.co.uk](https://ilovetrains.co.uk/darwin-push-port); stations from NaPTAN, OGL v3.0
- **Italy:** [TrainStats](https://trainstats.altervista.org), collected from ViaggiaTreno
- **Netherlands:** [Rijden de Treinen](https://www.rijdendetreinen.nl), CC BY 4.0
- **Austria:** ÖBB-Infrastruktur, CC BY 3.0 AT, and ÖBB-Personenverkehr, CC BY 4.0
- **Germany:** Deutsche Bahn, via [piebro/deutsche-bahn-data](https://github.com/piebro/deutsche-bahn-data), CC BY 4.0
- **Maps:** © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL; background map by [OpenFreeMap](https://openfreemap.org); relief from [Terrain Tiles](https://github.com/tilezen/joerd/blob/master/docs/attribution.md)
