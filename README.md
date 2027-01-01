# Force posture and stability globe

An interactive 3D globe in one web page:

- **Borders and capitals.** Every country and its first-level regions, with capital cities labelled.
- **Stability layer.** Each region is coloured by a political stability score (World Bank, adjusted for recent conflict deaths recorded by UCDP).
- **Reports layer.** Pins mark public news reports of United States and allied military concentrations, movements and planned actions. Each pin links to its source.

The page is [index.html](index.html). It draws on two `<canvas>` elements (the globe and its labels) and reads its data from [data/](data/).

## See it

**Live page: <https://brettmax.github.io/force-posture-globe/>** (nothing to install).

To run it on your own computer instead, you need [Node.js](https://nodejs.org) 20 or newer, a browser with WebGL, and an internet connection (the page loads three.js, earcut, topojson and its fonts from public CDNs).

```
git clone https://github.com/brettmax/force-posture-globe.git
cd force-posture-globe
npm start
```

Then open <http://localhost:8080>. If that port is taken, run `node serve.mjs 8081` and open that port instead. `npm start` runs [serve.mjs](serve.mjs), a small web server with no dependencies that answers only on your own computer. Opening `index.html` by double-click does not work: browsers refuse to load modules and data from a plain file.

## What is in here

| Folder | What it holds |
|---|---|
| `index.html`, `src/` | The page and its code. No build step. |
| `data/` | The data the page loads: map shapes, scores, capitals, and one file of reports per research sweep under `data/sweeps/`. |
| `raw/` | The open data the map and stability layers were built from (about 64 MB). |
| `pipeline/` | Scripts that turn `raw/` and `research/` into `data/`. |
| `research/` | The collected and fact-checked reports behind the pins, one folder per sweep. |
| `test/` | Tests for the model and the pipeline. |

## Rebuild the data

```
npm run setup            # once: installs the pipeline's three libraries
npm test                 # 55 tests
npm run data:geo         # map shapes from raw/
npm run data:stability   # stability scores
npm run data:capitals    # capital cities
npm run data:events      # reports layer from the sealed sweeps in research/
```

## The daily refresh

The reports layer is refreshed once a day by a research routine run by Claude Code: six finders and three fact-checkers collect the reports published since the last sweep, and `node pipeline/refresh.mjs build` checks them and rebuilds `data/`. Then `node pipeline/refresh.mjs share` commits the new data and the sealed research and pushes them here, which updates the live page. It commits nothing else, and it refuses if a path of the computer it runs on is left in what it would commit.

The routine's instructions are in [pipeline/daily-task.md](pipeline/daily-task.md). It is a template: put your own project folder in place of `<PROJECT_FOLDER>` and your own artifact in place of `<ARTIFACT_SLUG>`.

`research/published.json` records what was last sent to the maintainer's private copy of the page. It does not affect the copy served from this repository.

## Data and credits

- **Map shapes and capitals:** [Natural Earth](https://www.naturalearthdata.com), public domain.
- **Political stability scores:** World Bank, Worldwide Governance Indicators, "Political Stability and Absence of Violence/Terrorism", [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Conflict deaths:** Uppsala Conflict Data Program, UCDP Candidate Events Dataset, versions 26.0.10, 26.0.11 and 26.01.26.09, <https://ucdp.uu.se/downloads>, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Cite: Hegre, Håvard, Mihai Croicu, Kristine Eck, and Stina Högbladh (July 2020) Introducing the UCDP Candidate Events Dataset. Research & Politics. UCDP is part of and funded by DEMSCORE, national research infrastructure grant 2021-00162 from the Swedish Research Council. The files in `raw/ucdp/` are unchanged copies.
- **Reports:** summaries written for this project from public news and official releases. Each links to its source, which holds the rights to its own text.

The scores and the pins are a reading of public sources on the date shown in the page. They are not an official assessment, and a pin marks where a report places an event, not a surveyed position.

## Limits

- The page needs WebGL and an internet connection.
- Touch gestures and screen readers have not been tested on real devices.
- A few capitals are hidden when a pin covers them until you zoom in.
