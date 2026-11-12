---
name: refresh-geometry-assets
description: Rebuild the prebuilt routing graphs used to draw corridors along real infrastructure. These are the rail graph (rail/rail-graph-v1.bin, for trains), the major-road graph (road/road-graph-v1.bin, for coaches and buses) and the tram / metro track graph (rail/urbanrail-graph-v1.bin, aligns local-transport lines that come without shapes). Both are built from Overture Maps and stored in R2. Use when Overture publishes a new release, when lines look wrong or miss new track or roads, after changing the graph format, costs, or road classes in packages/etl/src/geometry, or when the weekly build warns "no rail graph" or "no road graph".
---

# Refresh geometry assets (rail + road graphs)

Corridor lines are routed on two graphs built from Overture Maps transportation segments.
Extracting each one from Overture takes about 30 min (a full refresh, `src/assets.ts`, extracts all three in one scan of
~40-45 min with `ensureOvertureExtracts`), so they are built monthly (and whenever build-deploy finds R2's
`version.json` out of step with the code) and stored in R2.
The bucket is `eurotrainbusmap-assets`:

| key | content | size |
|---|---|---|
| `rail/rail-graph-v1.bin` | standard, narrow and unknown gauge rail (disused / abandoned / under-construction kept at ×4 / ×6 / ×3 cost), 20 m geometry, gaps < 300 m bridged, fragments < 3 km dropped | ~27 MB |
| `rail/urbanrail-graph-v1.bin` | Overture rail classes `tram`, `subway`, `light_rail`, `funicular`, `monorail` (the other graphs drop them), 20 m geometry, dead ends within 60 m of other track joined, fragments < 600 m dropped; ~2 MB (23 MB extract, ~23 min to extract, 5 s to build). Used only by the local-transport layer (`packages/etl/src/urban/align.ts`), `ETBM_URBAN_RAIL_GRAPH` overrides | ~2 MB |
| `road/road-graph-v1.bin` | motorway, trunk, primary, secondary and tertiary roads plus their `_link` ramps, 30 m geometry, fragments < 20 km dropped | ~114 MB (3.5 M nodes, ~530 MB RAM) |

`v1` is `RAIL_FORMAT` in `packages/etl/src/geometry/railbin.ts`. The file format is shared and
`header.kind` says whether a file is rail or road. If you change the binary layout, bump the
format. That changes the keys, so builds using the old keys keep working.

The weekly build (`build-deploy.yml`) downloads every key in the R2 `manifest.json` into
`work/assets/` and exports `ETBM_RAIL_GRAPH` and `ETBM_ROAD_GRAPH`. If neither is set,
`buildGeometries` also looks in `<work>/geometry/` and `<work>/assets/<kind>/`. If a graph is
missing, the corridors become unsnapped curves and the log shows a `WARNING`.

## Normal refresh (CI): automatic

You normally do **not** run anything by hand. The R2 bucket carries `version.json`, the stamp of the code that built
its assets (`packages/etl/src/assets-version.ts`: `ASSETS_VERSION`, `COVERAGE_ID` + boxes, the asset keys incl. their
format versions). Every **build-deploy** run (weekly, dispatch) first compares it with the code
(job `assets`); when it is missing or different, job `refresh` runs `refresh-assets.yml` as a reusable workflow with
all parts, and job `build-deploy` then rebuilds the data with the new assets and deploys.

So, after changing graph costs, road classes, the extract or the binary layout:
1. bump `ASSETS_VERSION` in `packages/etl/src/assets-version.ts` (a `RAIL_FORMAT` bump or a coverage change is detected
   without it, through the keys / coverage in the stamp);
2. update `ASSETS_SOURCE_HASH` there (`pnpm --filter @etbm/etl run assets-version -- --hash`): `test/assets-version.test.ts`
   fails whenever a file of `ASSET_SOURCES` (geometry graph / overture / railbin / refresh-rail, basemap, geonames,
   coverage, assets.ts) changes, to make you decide whether the assets change;
3. push to main: the next build-deploy run (Sundays, or Actions → "Build data & deploy" → Run workflow) refreshes R2
   (~2 h from scratch, less with cached Overture extracts) and rebuilds.

By hand (still possible): Actions → "Refresh build assets (R2)" → Run workflow; it also runs monthly on the 4th.
- `only` takes a comma-separated subset of `geonames,basemap,tiles,rail,urbanrail,road`. Use `rail,road` to rebuild only the graphs.
  `build` (default on) dispatches build-deploy afterwards (`rebuild=true`, `refresh_assets=never`).
- It runs `packages/etl/src/assets.ts`. That calls `buildRailAsset` / `buildRoadAsset` from
  `packages/etl/src/geometry/refresh-rail.ts`, then uploads the new or changed files and `manifest.json`, deletes every
  R2 object the new manifest does not list (no old versions are kept; the listing via the Cloudflare API also catches
  objects uploaded by hand) and writes `version.json` last. A partial run (`only` without every part) on assets that
  did not match the code leaves `version.json` stale, so the next build-deploy rebuilds everything.
- The manifest lists exactly `ASSET_KEYS` (`src/assets-version.ts`). After bumping `RAIL_FORMAT` the new keys are in
  `ASSET_KEYS` (through `RAIL_GRAPH_KEY` etc.); the stamp then differs and the next build-deploy refreshes, which removes
  the old `-v1` files locally and in R2.
- The Overture extracts are kept in the Actions cache. A re-run on the same
  release skips the S3 scan; a new release is detected through the STAC catalog and re-extracted.
- The Actions cache key is `overture-v4-*`: bump it whenever the extract definition (classes, flags, coverage boxes) changes, or an old extract of the same release is reused (v4: Canary Islands + Morocco).
- Check the log for these lines: `rail: wrote …`, `road: wrote … (NN MB, release …)`, and `pruned … components`.

## Local build / debugging

```sh
cd packages/etl
pnpm rail:refresh ../../work            # -> ../../work/geometry/rail-graph-v1.bin
pnpm rail:refresh ../../work --road     # -> ../../work/geometry/road-graph-v1.bin
pnpm assets -- --out ../../work/assets --work ../../work --only urbanrail   # -> work/assets/rail/urbanrail-graph-v1.bin
# all assets, like CI:
pnpm assets -- --out ../../work/assets --work ../../work --only rail,road
```

- The latest release comes from https://stac.overturemaps.org/catalog.json. To pin one, set
  `ETBM_OVERTURE_RELEASE`. Extracts are cached as `<work>/overture/{rail,road,urbanrail}-<COVERAGE_ID>-<release>.parquet` (`COVERAGE_ID` and the
  extracted boxes are in `packages/shared/src/coverage.ts`; graphs record it as `coverage` in their header, and a build that
  loads a graph of another coverage logs `WARNING … graph covers …`).
  To reuse an existing file, set `ETBM_RAIL_PARQUET` / `ETBM_ROAD_PARQUET`.
- DuckDB memory is capped by `ETBM_GEOMETRY_DUCKDB_MEMORY` (default 4GB). It uses 4 threads, spills to disk and
  keeps no external file cache. `AWS_*` env vars are hidden from DuckDB, because the bucket is public and
  sending credentials gives a 403.
- Measured times are in `packages/etl/src/geometry/README.md`.
  - Rail: ~28 min to extract, ~1 min to build.
  - Road: ~28 min to extract (994 MB), ~4 min to build. Peak RSS ≈ 1.2 GB for the graph, 2–3 GB for DuckDB.
  - All three in one scan (asset refresh): the remote read is shared, so ~1× instead of ~3× (one source file: 39 s
    against 118 s). Each extract has exactly the rows of a separate scan, written in source order (file, row),
    so unlike a separate remote scan, whose row order varies from run to run, it is deterministic.

## Verify

```sh
cd packages/etl
npx vitest run src/geometry
node --no-warnings --import tsx src/geometry/demo.ts ../../work /tmp/geom-demo
```

The demo loads both graphs and should print `success 14/14`. It checks 10 rail pairs, for
example Köln–Frankfurt on the high-speed line and London–Paris through the Channel Tunnel. It
also checks 3 coach pairs (Berlin–Praha via Dresden, Wien–Budapest via Győr, Madrid–Valencia)
and one ferry (Bari–Igoumenitsa), which must stay an unsnapped curve. Open `demo.png` and check
that each coloured line follows the grey network.

After a data build, look at the log line
`geometry: … rail N (routed X, …, fallback Y), road M (routed R, shape S, fallback F; T s)`.
Fallbacks should be a small fraction.

## Gotchas learned

- The road extract with `tertiary` is 1.99 GB / ~30 min (4 classes: 1 GB); `pnpm rail:refresh ../../work --road` then needs ~2 GB RSS
  for the graph and ~8 min for build + zstd-19. The graph geometry tolerance (`ROAD_SIMPLIFY_TOL`) caps road accuracy: 50 m was too coarse.
- Rebuilding a graph from a cached parquet takes 1-8 min, so tolerance / bridging / cost experiments are cheap. Run the rail and road
  extracts in the background with `NODE_USE_ENV_PROXY=1`; two at once work (they share the proxy; ~1 h for both).
- Why a corridor does not route: snap the stations (`Router.snap`), compare components, route with a huge `maxLen`. Typical causes:
  OSM tags a piece of an operating line `is_disused` (now kept at a cost), a siding ends 100-200 m short of the main line (bridged),
  station > 1.5 km from heavy-rail track (tram / light rail, not in the graph).
- Fast geometry iteration: run the build once with `ETBM_DUMP_GEOM_REQS=work/geom-reqs.json`, then call `buildWithRouter(reqs, rail, log, road)`
  from a `.mts` script (about 1 min for all 69k corridors).
- Overture rail segments carry no usage / service / maxspeed / electrification / track-count information: in release
  2026-09-23.1 `subclass`, `speed_limits` and `routes` are empty for every rail segment (checked around Pardubice), only
  `rail_flags` (is_passenger, is_freight, is_bridge, is_tunnel, is_covered, is_disused, is_abandoned) and names. So
  "which line do trains really take" is not a graph cost question: it is solved at routing time in
  `packages/etl/src/geometry/guide.ts` (feed shapes guide the route; hops ≥ 25 km are re-routed by the trains/day of
  all other hops per edge). Tune it on a geometry dump (`ETBM_DUMP_GEOM_REQS`, requests carry `tpd` / `tpdLong`) with
  shaped hops as ground truth: route them without the shape and count how often the result covers < 80 % of the shape.
- High-speed lines are not a graph attribute either: the graph's name-based cost multiplier (×0.85 / ×0.93,
  `overture.ts` COST) is read back at routing time (`edgeCost / edgeLen < 0.985`, `guide.ts` `highSpeedEdges`), and
  conventional trains (no TGV / ICE / AVE…, `isHighSpeedService`) are kept off those edges unless their timetable is
  faster than 140 km/h on the classic route. So a rebuilt graph keeps working as long as the multipliers stay < 1 for
  high-speed names and ≥ 1 for everything else. Improving coverage means better name patterns (`HIGH_SPEED_NAME`) and a
  graph rebuild (new key); OSM `highspeed=yes` would be better but Overpass / Geofabrik are not reachable from the sandbox.
- Some OSM *proposed* LGVs (GPSO south of Bordeaux) are in the graph as ordinary track named LGV; they are mostly
  disconnected, so nothing routes on them today, but a filter on OSM `railway=proposed` would need a graph rebuild.
- Rail routing forbids (costs half the straight-line hop distance, ≤ 50 km) reversing at a fork (`route.ts`
  `reversalCost`, `RAIL_ROUTER_OPTS`). The search runs on directed edges (2 × edges states): ~35 % slower than the old
  node-based A* (rail geometry ~75 s instead of ~56 s offline on 49.8k corridors).
- Offline comparison of geometry changes: dump the requests once (`ETBM_DUMP_GEOM_REQS`), then run `buildWithRouter` on the
  rail requests with the old code (a copy of `src/geometry` from `git show HEAD:…` inside `packages/etl`, so node_modules
  resolve) and the new one, and compare with `coverage` (< 0.9 both ways = changed). An SVG of the graph around a corridor
  (grey track, orange high-speed edges, old / new line) rendered with Playwright was the fastest way to judge a change.
