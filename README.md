# EuroTrainBusMap

A transit-diagram style map of intercity rail and bus connections across Europe (incl. UK,
CH, NO, the Balkans, Turkey and Ukraine, the Canary Islands and Morocco). Click a city to see every city reachable by a
*direct* train/coach/bus – and, if you switch it on, every city reachable with one or two same-day
connections –, click a pair for the timetable (or the journeys with changes), click a departure for the trip's stops and
the onward connections from any of them. Fully static: a weekly pipeline turns ~150 public GTFS feeds into JSON files
served from Cloudflare.

## Architecture

```
packages/
  shared/   schema.ts – the data contract (Manifest, NetworkFile, CityFile, …) + pack.ts (compact network encoding)
  etl/      data pipeline (Node 22 + DuckDB): GTFS feeds → static JSON
    feeds.json          data-driven feed list (Transitous mirror + Mobility Database fallbacks, per-feed options)
    operators/          operator adapters: one re-runnable script per operator for what is not a generic rule
                        (SNCF coach categories, Entur replacement trains, Trenitalia brand, ZOU! feed…; see its README)
    generators/         feed generators: one script per source without GTFS that turns its timetable web page or API
                        into a GTFS feed on every build (ŽFBiH Bosnia and Herzegovina rail, redvoznje.ba intercity
                        buses; see its README)
    data/classify-keywords.json  generic multilingual keyword lists of the route classifier
    src/cli.ts          `build-data` entry: download → load (DuckDB) → build
    src/gtfs/load.ts    per-feed loading: only kept routes/trips/stop_times/stops, calendars → service days
    src/build.ts        cities, stations, dedup, patterns, corridors, geometry, output, sanity
    src/core/*          pure logic (classification, calendars, names, city assignment, station merging,
                        pattern building, cross-feed dedup) – unit tested in test/
    src/geometry/       corridor geometry: rail / coach+bus routing on graphs built from Overture (OSM) rail and major roads
    src/urban/          local transport (metro / tram / local bus) display layer: own GTFS pass, own tiles (see "Local transport" below)
    src/packs.ts        last stage: groups every tile layer by area into a few hundred tile packs (see "Tile packs" below)
    urban-feeds.json    extra GTFS feeds that only feed the local layer (kept out of feeds.json: the intercity pipeline is untouched)
    src/assets.ts       builds the slow-changing inputs stored in R2 (see below)
  web/      MapLibre front end (Vite); reads data/ at runtime
```

Pipeline in short:

1. **Feeds** – resolved from `feeds.json` (Transitous file names are looked up in its index, so
   year-suffixed names roll over automatically), downloaded with a custom User-Agent, 3 at a time,
   ETag-cached in `work/cache`. A stale primary source falls back to the next URL. **Out-of-date feeds are kept and
   labelled** (`gtfs/validity.ts`): a feed whose last service day (calendar / calendar_dates) or `feed_info` end date lies
   before the build's first day is *stale*. Up to `staleMaxDays` (feeds.json, 730 days; `--stale-max-days`) after its
   end it is loaded with its last service pattern projected onto the build window (per weekday the typical day of its
   last six weeks, so holidays are outvoted), every route marked with the expiry date (`Route.expired`; "Timetables out
   of date — expired 15 Jul 2025" on departures, trips, journey legs, local-line popups and in the data sources;
   `staleFeeds` in the build report); in the dedup a current copy of a trip always wins. Older feeds are skipped
   (warning "out of date …", `expiredFeeds`). Nothing is stored between builds: the projection is computed from the zip
   every time, a feed becomes current again by itself when its source publishes a new timetable, and a source that
   disappears or stops parsing drops out. See docs/data-sources.md §7.
   Operators that publish no GTFS get a **generated feed** (`packages/etl/generators/`, source `{ "generated": "<id>" }`
   in `feeds.json`): a script per source fetches the operator's timetable page, parses it strictly (known table
   structure, footnote texts mapped to hard-coded calendar rules, a check that the timetable is current) and writes a
   validated GTFS zip into the feed cache, which then goes through the normal pipeline. A generator that fails (page
   changed, unknown footnote, network) is logged and its feed skipped; the build goes on without it. A source that
   parses but is out of date (ŽFBiH page still on last year's timetable, redvoznje.ba not re-confirmed for 60 days)
   gives a feed flagged stale (`info.stale`, its `feed_info` end date), which the build keeps and labels like an
   expired GTFS feed. Its
   routes carry the source page and the time it was read (`Route.src`, `Route.srcAt`), shown as
   "Timetable: zfbh.ba · retrieved 19 Oct 2026" in the trip schedule and the journey legs (and in the data sources).
2. **Load** – each zip is unzipped, filtered and loaded into a DuckDB file, then deleted. Kept:
   heavy rail (long distance, regional/suburban), coaches and *intercity* buses (≥ 15 km span,
   urban modes/operators dropped). Rail is classified LongDistance/Regional from extended route types,
   train category tokens and operators (keyword lists in `data/classify-keywords.json`); the night-train flag is set.
   Operator-specific fixes (a feed's coach categories on rail routes, its replacement trains, extra feeds) are operator
   adapters (`packages/etl/operators/`, one file per operator, applied in id order and refused when two touch the
   same value).
3. **Stations** (`core/stations.ts`) – stops are merged into stations first, purely spatially, from several weak
   signals, none trusted alone: the feed's `parent_station` (explicit but rarely maintained), *near* (≤ 60 m always;
   ≤ 150 m when a rail stop is involved, shrinking to 100 / 70 m where many differently named stops lie around, so
   cities are not chained into blobs; two bus stops with different names are two places and only merge at the same
   spot), *name* (same normalised name within 250 m, 400 m around rail stops; a lone town name inside a longer one is
   only weak evidence), *terminal* (a bus / coach terminal – "ZOB", "gare routière", "Coach Station", "autobusni
   kolodvor", "Autogara", "Otogar"… – within 450 m of a rail stop with a compatible name) and *isolated* (≤ 300 m and
   no other differently named stop within 400 m: a small town's station and its bus stop). Strong signals are applied
   first; a merged cluster may not exceed 250 m (near) / 450 m (name, terminal, isolated) between centroids. The reviewed
   `data/stop-names.json` merges are applied afterwards (a target is found by the name of the station or of any of
   its stops). A station's name is the best name among its stops *after* `sanitizeName` (raw ids such as
   `# f3583`, `"ROMA | "` prefixes, HTML entities) and after removing platform / track / stand / bay qualifiers in the common
   European languages (`stripPlatform` in `core/names.ts`: "Paddington (Platform 6)" → "Paddington"); the map label
   drops the city prefix ("Berlin Hbf" → "Hbf") only while the remainder is distinctive (`shortStationName`: "London
   Bridge", "Paris Nord", "Leeds Central" keep the city).
4. **Cities** (`core/cities.ts`) – the selection unit, grouping stations: every *station* is assigned to a GeoNames place
   (population-scaled radius; city districts and, for big cities, places of their administrative unit within ~1.8
   radii / 30 km absorbed; local names such as "München", "Praha", "İstanbul"; an *agglomeration* – a big plain PPL known only
   by its region, such as "Marne La Vallée" – absorbs nothing and only gets the stations named after it and their forecourt
   within 600 m, so it does not swallow Champigny, Chelles or Bondy). Rail and coach stations must also be
   within the place's *core* (45 % of the radius for a village, growing to the whole radius from 200 000 inhabitants,
   so Paris and London group all their stations) or carry the place's name ("Aix-en-Provence TGV" at 8 km). A
   village beside a town therefore keeps its own station: it becomes a synthetic town named after the station
   (Anchamps ≠ Revin, Limerick Junction ≠ Tipperary). Bus-only stops keep the plain catchment rule (nearest place, 5 km
   fallback; one carrying exactly the name of a rail / coach station within 1 km joins that station's place). A synthetic town
   whose name is the name of a GeoNames populated place of any size within 4 km (`matchVillage`; the villages below cities1000
   come from the per-country dumps, asset `geonames/villages-europe.tsv.gz`) becomes that *village* ("Scariff" = GeoNames
   "Scarriff", 770 inhabitants; towns matching the same village are joined). Bus stops count as destinations in every named
   place – GeoNames towns and villages, whatever their population; stops in the remaining synthetic towns (stop clusters named
   "School Road", "Road End", a farm) are listed in the trip schedule only (see 6 and 9). Synthetic towns with a generic name (≥ 4 of them: "Road End", "Hotel", "Mairie") get the nearest place
   added ("Road End (Strathy)"). Cities never influence the drawing.
5. **Dedup** – the same train/coach present in several feeds (DE+AT+CH+CZ…) is detected by matching
   (city, time) sequences and kept once, with merged calendars. The kept trip also takes the boarding / alighting
   restrictions of the dropped copies, and of the copies a feed leaves to a dedicated operator's feed
   (`exclusive` in the operator adapters, `packages/etl/operators/`; kept by the loader as `limit_hints`): the more restrictive copy wins. The Eurostar feed lets
   anyone ride Rotterdam → Amsterdam, NS's copy in nl-openov (no domestic travel) does not.
6. **Patterns & trips** – station sequences with offsets, deduplicated (a bus pattern keeps the stops in named places (towns and
   villages, `busPlace`), one main stop per smaller town and the entry / exit stops of a big city; the stops it leaves out are kept with
   their times as the run's full stop list, `ScheduleRun` in `packages/shared/src/schema.ts`, shown only in the trip schedule); calendars as 60-day bitmasks starting the day before the build (Berlin date), so viewers in earlier timezones stay covered.
   Boarding / alighting restrictions: GTFS `pickup_type` / `drop_off_type` 1 ("no pickup" / "no drop off") become
   `Pattern.limits` (restricted stops only, `StopLimit` bits). Types 2 / 3 (phone the agency / ask the driver) are
   ordinary stops: the Austrian PTA feeds mark ordinary trains and buses with 2, NS's international trains their
   reservation-only stops, German heritage lines their request stops. A ride from A to B needs boarding at A and
   alighting at B; the web app applies this to the destinations, pair timetables, onward connections, the station
   lists and the search with changes (the vehicle still passes such stops), and labels the stops in a trip's schedule
   ("drop-off only" / "boarding only"). Typical cases: no domestic travel on Eurostar and Nightjet trains in the
   Netherlands (from NS's copies, see 5), long-distance trains that only set down (Trenitalia at Roma Ostiense) or
   only pick up (ICE at Berlin Südkreuz), pick-up / set-down-only stops of British and Irish coaches (National Express), express
   buses that carry no local passengers inside a city (Norway, Sweden, Asturias). FlixBus, BlaBlaCar and European
   Sleeper publish no restrictions. Full build: 31.7k of 412k distinct patterns have restricted stops, 8.3k of 1.1 M
   direct city pairs disappear; the timetable shards grow by ~0.8 %, the transfer timetable by ~0.6 %.
   Invalid stop times are repaired (`repairTimes` in `core/patterns.ts`): hops of more than 3 km that take no time or would need more than 450 km/h (rail) / 160 km/h (road), as in a Milan–Paris–Lyon pattern whose Paris and Lyon calls both read 12:00, get times interpolated by distance between the surrounding valid times (extrapolated at a typical speed at the end of a trip); the UI never shows "0 min" between two cities.
7. **Corridors** – the drawn network connects *stations*: a corridor is an undirected edge between two stations
   that are consecutive stops of a trip, between cities as well as inside one (Tipperary – Limerick Junction,
   Paddington – Ealing Broadway), so lines are continuous at every zoom. Trips/day per category; geometry routed on the
   rail graph (trains: along the feed's shape where it lies on the track – a deduplicated trip takes a dropped copy's
   shape – else the shortest path, and hops of ≥ 25 km are then routed again with lightly used track made up to ×2 more
   expensive, using the trains/day of all other routed hops per piece of track, so non-stop trains stay on the main
   line instead of a shorter branch; `src/geometry/guide.ts`), else – rail replacement buses, tram-trains, stops far from any track – on the road graph, or
   (coaches/buses) on the road graph; ferries, islands and anything not routable become *approximate alignments*
   (`Corridor.snapped` = false), drawn thin and dashed, never as solid straight lines. Rail graph holes are bridged
   (disused / under-construction track stays routable at a high cost, dead ends within 300 m of another component are
   joined). A line ends exactly at its two stations (a straight stub joins a station to its snapped track point
   if that is ≤ 1 km, `STUB_MAX_M`); a city's point is its main station (busiest rail station, else busiest stop;
   `src/core/anchor.ts`) and is only the marker of the city dot / label.
8. **Line graph** (`src/core/segments.ts`) – corridor geometries are conflated onto shared
   reference lines (resampled every 100 m, matched within 80 m with a similar direction, rail with
   rail, road with road) and cut where the set of corridors using them changes; every segment is
   simplified with Douglas–Peucker at 12 m (routed) / 60 m (unsnapped curves). Each piece of
   track/road is stored and drawn once (`NetworkFile.segments`, `Corridor.segs`) with the summed
   traffic of all corridors on it, so an express A–C no longer draws a second line beside A–B–C.
9. **Output** (`data/<build>/`): `network.json` (packed, ~10.6 MB raw / ~4.5 MB gzip; the full network for tools – the web app uses the map data below),
   `calendars.json`, `attribution.json`, `basemap/{borders,labels}.json` (Natural Earth 1:10m borders) and `shard/<n>.json` – the per-city
   timetables, grouped into ~600 shards of spatially neighbouring cities (`City.shard`), and `sched/<n>.json` – the full stop lists of
   the runs whose pattern leaves stops out (`Pattern.run`), one file per 4 shards (`scheduleFile`), loaded only when a trip's schedule opens.
   `network.json` and `layers/` (the tile layers before packing) are not deployed.
   `data/manifest.json` points to the current build.
10. **Map data** (`src/mapdata.ts`, formats in `packages/shared/src/netmap.ts`) – what the web app
   actually loads, so phones never download the whole network:
   - `core.json` (~0.7 MB gzip): cities only (names, positions, importance, shard) + tile zoom range;
     the only data needed to start.
   - Tile layer `net` (z2–9, ~4700 tiles, ~41 MB gzip total, + `net-m` z2–6 for mode filters; only tiles that contain data,
     served from the tile packs, see "Tile packs" below):
     gzipped Mapbox vector tiles of the drawn network (layers `seg`, `city`, and at z9 also `st` stations),
     overzoomed beyond z9. z9 (extent 8192 ≈ 6 m) holds the stored
     geometry almost unsimplified, z7/z8 are simplified to ~200 / ~100 m. Features are filter-independent: per category width/LOD level; the
     style packs the visible categories side by side. Low zooms only hold what is shown
     there, with equal neighbouring segments merged. Lines are revealed as a whole: per category,
     corridors (hops between consecutive stations) that meet in a station where exactly two of them
     meet form a chain (`packages/shared/src/lines.ts`, ends at junctions), and a chain gets the
     earliest LOD level of its hops – a route no longer shows up piece by piece because its
     patterns skip different stops. LOD is density-aware
     (`packages/shared/src/density.ts`): the target is a roughly even amount of ink per screen
     cell, so where the map around a line is sparse, whole chains of regional rail, coach and bus
     lines appear as early as the budget allows (floors: long-distance 3, regional/coach 4, bus 5),
     in importance order within an ink budget (3000 px of line per 256 × 256 px, checked on a
     64 px grid over a 192 px window, so a sparse region next to a dense one – Northern Ireland,
     Northern England, the Balkans – fills up on its own), never in dense areas beyond the
     budget, and only connected to the visible network (by city) – except in *empty regions* the network
     cannot grow into (Iceland, an island's or a remote valley's bus network): up to z6, where nothing
     is visible within 2 cells (128–160 px), the most important unconnected line *seeds* a network of its own (from z4,
     below the category floors) and the region grows from it; computed globally in the ETL, so
     neighbouring tiles always agree. City markers likewise: the importance tiers (`cityTierZoom`) are global, so
     `cityProps` makes them locally relative (`localTierZooms`): in importance order a city may show from z4 on as
     soon as no city shown at that zoom lies within 140 px, never later than its tier (Reykjavík, Tromsø, Akureyri
     show with their lines; in Germany or Benelux the tiers already fill that spacing). **Mode filters**: the levels are computed for every subset of
     the four modes (15 scenarios sharing one pass, ~40 s; only the subset's own ink counts, so
     with "Coach" alone the coaches fill the room the trains left; a subset never shows a line later
     than a superset). Tiles store the all-modes level `l{k}` plus, where it differs, the subset levels
     packed as base-16 digits `s{k}` (cities: `n{k}`), and the style picks the digit of the active
     filter. Up to z6 a filtered view loads its own tile layer `net-m` (~12 MB, ~160 tiles: the union of
     all scenarios is 2–3× heavier at low zoom, kept in packs of their own), so the default view stays light; from z7 `net`
     serves every filter (the protocol redirects). Lines fade in over 0.7 zoom levels ending at their level
     (`FADE_ZOOM`; tile z already holds everything that starts fading in before z+1), city
     markers/labels and stations fade the same way (style `line-opacity` / `circle-opacity`
     interpolated over zoom with per-feature stops). Stored gzipped because static hosts don't
     compress protobuf; the app inflates them (DecompressionStream).
   - **Cities and stations in the UI**: zoomed out a click selects the *city* (reach = the union over all its stations);
     from `STATION_ZOOM` (10.5) the dots and labels of stations are clickable and select that *one station* (reach and
     timetables only use trips boarding there; URL `#from=paris&station=gare-de-lyon`, the slug of the station's short
     name; the panel lists the city's stations as buttons and "All of Paris" returns to the city). Nothing marks a
     city's member stations permanently: only while a city (or one of its stations) is selected, a soft ring is
     drawn around each of its stations (`member-ring-*`, stronger for the chosen one). Timetable rows always show the
     station each departure leaves from / arrives at.
     In the panel's station list, stations without departures under the mode filter are greyed out (tooltip: which modes
     serve them; `logic/stations.ts`), long lists get a search field, and the timetable's date opens a month calendar with a
     dot on every day the pair's service runs (`serviceDates`). Modes are drawn with one pictogram each (`ui/icons.ts`).
   - **Trip schedule** (`logic/schedule.ts`, panel view `schedule`, URL `&legs=…&trip=1`): a departure opens the whole run of
     its vehicle – every stop of the pattern from its first stop (shards hold every pattern with its full stop list and the geo
     file every station those patterns call at, so no extra data is needed; regional *buses* only keep stops in towns ≥ 1000
     inhabitants, see `processTripStops`). Stops are drawn on a vertical line in the mode colour from boarding to alighting,
     grey before and after; a stop shows its departure (first / intermediate stops), its arrival (last stop, alighting stop) or
     both when it dwells more than 5 minutes (`DWELL_SHOW_MIN`), in the stop's local time with day shifts (+1) and foreign zone names
     relative to the boarding date. Every stop after boarding (outside the boarding city) opens the onward connections from it
     (`chooseStop`: the leg's alighting stop becomes that stop) and shows how many there are (3 h window, the vehicle itself not
     counted), computed lazily when its row scrolls into view (`App.onwardCount`, loads that city's shard). Onward connections
     start from the arrival *station* only; "All stations of X" (offered once per city, for places with several stations and
     importance ≥ 0.6, shown once it adds departures; URL `onward=city`, toggle in the connections view) boards anywhere in the
     city with the walking transfer time (`CityFile.transfers`, at least `minTransfer`; stations too far apart to walk are not
     combined, see the walking transfers below). Back goes
     connections → schedule → departures (see **Navigation and edits** below). On the map the ridden part is highlighted as before and the rest of the run (before
     boarding / after alighting) is drawn thin and faded (`Highlight.context`, layers `hl-ctx*`).
   - **Connections with changes** (`logic/transfer.ts`, worker `data/transfer.worker.ts`, client `data/transfer.ts`; URL
     `changes=1|2`, `mintransfer=<min>`, `wait=<min>|day`, written only when they differ from the defaults 0 / 10 / same day; the
     minimum transfer and maximum wait are also remembered in localStorage). The city panel shows "{n} direct destinations", then
     "{m} destinations with 1 same-day connection" (and with 2) with a pencil that opens the settings dialog (the journeys of a city pair
     show the same options as a line with a pencil under the title, `Panel.pairSettings`): number of connections
     (0 = direct only, the default; 1; 2), minimum transfer time (at the same station; a change between two stations of a city takes at
     least the walk between them, `CityFile.transfers`), walk, cycle or local transport between stations (URL `xfer=bike` /
     `xfer=transit`, remembered too; see the walking and transit transfers below) and maximum waiting time (1–12 h or "same day":
     the connecting departure leaves before local midnight of the arrival; an arrival between midnight and 04:00 may not wait
     out the night, `NIGHT_END_MIN`). The search runs for the travel day (the view's date, else
     today, origin-local; a date bar under the count changes it), mode filters apply to every leg. Lists: "Major destinations / Other
     places (direct)", then the same per level "(with 1 connection)", "(with 2 connections)", each place with the change city of its
     fastest journey ("via Limoges") and that journey's duration; lists of places with connections render 300 rows until "Show all" or
     a filter. On the map direct lines keep their colour and width, lines ridden after one change are drawn thin in the category colour
     at ~50 % opacity, after two changes at ~25 %, everything else stays grey (layer `hl-xfer`, built as GeoJSON in the worker); the
     1500 most important places reached with changes get lighter dots / labels. A place reached only with changes opens the
     **journeys view** (a pair without a direct service, `renderJourneys`): the journeys of the day grouped by *route option*
     (`logic/journeygroups.ts`: the brand of every leg and the change cities, e.g. "Intercités → Marseille-St-Charles → TER" or
     "TGV INOUI → Paris → TGV INOUI"; header with the duration range, changes and runs a day, below it one row per departure with
     the change time and the walk), each journey matched back to the boarding cities' shards (`matchLeg`) for route names; a row
     opens the journey's legs (schedule of the last leg, the walk between stations shown with the change).
     - **Continuing a journey** (`App.renderExtension`, URL `next=<city>`, then `parts=<n>,…`): while a journey (or a trip's
       schedule, or the connections from a stop) is shown, tapping another city on the map – or naming one in the "Continue from X"
       box under the journey – searches the journeys from the city where it ends to that city, leaving after its arrival
       (`SearchParams.after`: first legs board no earlier than the minimum transfer time / the walk from the arrival station, and
       within the maximum wait or the same day; at least 1 change, the set number if higher). The list is the journeys view with a
       "Continuing A → B" line and "Search A → C instead" (the old tap behaviour); a row appends its legs and opens the joined
       journey (header A → C, all legs and changes; an edit, see below: Undo returns to A → B). `parts` records where joined
       journeys end; journeys can so be built beyond the 2 changes searched at once (Bordeaux → Ventimiglia → Genova).
       When the last leg's vehicle runs on, the search also **stays on board** (`SearchParams.after.ride`, `rideOf`): that trip is
       boarded at the arrival stop at its own departure, whatever the minimum transfer time, and the journeys that do are marked
       (`Journey.stay`), never pruned by the other options (only by staying on with fewer changes arriving no later), grouped apart
       and listed first ("Stay on board to Marseille · arrives 12:36 · no change", then "Or get off in Montpellier and change" with
       the other options – another mode, a break). Picking one rides the last leg on (`joinStay`: its alighting stop moves, no leg
       or change is added); Undo returns to the journey before.
     - **Extending on the journey's own vehicles** (`extendLegPatch`, `extendAt`): in a trip's schedule and a journey's, the greyed
       stops after getting off the last leg ride on to that stop (the destination follows; the stop's count badge still opens the
       connections from there), the greyed stops before boarding the first leg board there (the origin and its date follow). Stops
       of the ride, and every stop of the legs in between, open the connections from there as before.
     - **Navigation and edits** (`upPatch`, `navPath` in `ui/state.ts`; `App.set` / `undo` / `redo`): moving between views and
       editing the shown journey are kept apart. The panel's top row has Back (‹, also Esc), the breadcrumbs of the views
       above (e.g. "Bordeaux › Nice › Journey"; a step-by-step journey shows each step's connections, "at Dijon", and the
       trip just before) and Close. Back always goes one view up – a journey or trip to its pair's journeys / departures,
       connections to the trip that got there, the journey so far to its connections, the continuation search to the
       journey – and never undoes an edit. Edits of the journey (a leg removed, riding on / boarding earlier, staying on board,
       another departure at a change, a continuation joined) each make a history entry that records what they did
       (`history.state.etbm`: `prev`, `undo`, `redo`; kept over reloads): Undo / Redo buttons in the top row (Ctrl/Cmd+Z,
       Ctrl/Cmd+Shift+Z) go back / forward to the journey before / after, as the browser's back and forward do; a notice
       says what the edit just did. A continuation joined replaces the continuation search's entry, so undoing it returns to
       the journey, not to the search.
     - **Search**: round-based (RAPTOR-like) over trips, not a time-expanded graph. Round 1 boards every trip leaving the origin on
       the day and records an arrival event at every later stop (intermediate stops included); round r + 1 boards at every city
       reached in round r every trip whose departure is feasible after one of the city's arrivals (transfer time per station pair,
       maximum wait / same day; arrivals per city sorted by time with a range maximum over the origin departure, so the boarding
       picks the latest origin departure in O(log n)). The last round of a reach search keeps one entry per pattern and boarding stop
       (the best "slack"), not per trip. Results per city: first round, fastest duration, change city, modes; hops ridden per round
       for the map.
     - **Journeys between a pair** (`searchOptions`): a plain RAPTOR keeps one label per trip (the latest origin departure), so a
       slower option riding into the same or another fast train is merged away (Bordeaux → Nice: Intercités → Marseille → TGV
       vanished behind TGV → Paris → TGV, and TER onward services behind the TGV). The pair search therefore runs the earlier
       rounds only to load the chunks, then a multi-label search whose label is the *brand sequence* of the legs so far
       (`TtChunk.pBrand`, `routeBrand`: route name without line / train number, "FlixBus N1138" → "FlixBus"; regional buses
       count by mode): a trip is boarded once per brand sequence arriving in time, every onward service of a change city is
       kept per arriving sequence. Events are only stored in cities from which the target is still reachable with the legs left
       (time-independent backward pass over the loaded patterns), which keeps it cheaper than the old single-label pair search.
       Results: per brand sequence the Pareto set over (later departure, earlier arrival), ties by the longer change; a journey is
       dropped when one with fewer changes and no other brand departs no earlier and arrives no later, or when it takes more than
       twice the fastest journey + 1 h. Measured (Mon 19 Oct, all chunks loaded, desktop Node): Bordeaux → Nice rail 0.3 s,
       all modes 0.75 s, Paris → Nice rail 0.5 s, London → Edinburgh 3.5 s (old: 0.4 / 2.8 / 2.0 / 5.1 s); in the browser
       (dev build, headless Chromium, chunks not cached) Bordeaux → Nice 2.1 s, of which 1 s loading.
     - **Walking transfers** (`packages/shared/src/walk.ts`, used by the ETL and the web app): a change between two stations of a
       city is a walk (with "Walk"; see the transit transfers below for metro / tram / local bus rides), so its time is a conservative
       estimate for every station pair: straight-line distance × 1.3 (street detour) at 75 m/min (4.5 km/h) + 3 min, rounded up,
       and at least the minimum transfer time; e.g. Paris Montparnasse → Gare de Lyon (4.1 km straight) is 75 min, 5.4 km.
       Pairs farther apart than a 2 h walk (6.75 km straight, ≈ 8.8 km on foot) get no walking transfer, i.e. no change between them
       is offered. The ETL writes the minutes of every pair within that range to `CityFile.transfers` and the transfer timetable
       chunks; the journeys view shows "75 min walk Montparnasse → Gare de Lyon (Paris) · 5.4 km". In the search, arrivals at
       stations out of walking range of a departure station are left out of that station's range maximum (a filtered copy of the
       city's arrivals, cached per excluded set).
       With "Cycle" in the settings (`TransferSettings.changeBy = "bike"`) a change between stations is a bike ride instead:
       the same street distance at 14 km/h including stops (233 m/min; measured urban averages are ≈ 15–15.5 km/h in
       Copenhagen, 14.4 km/h in Amsterdam, 16.9 km/h in Arnhem, so the conservative end) + 5 min to take and park the bike,
       rounded up, at most 1 h (≈ 9.9 km straight); a change is still walked where that is no slower (short ones).
       Montparnasse → Gare de Lyon becomes "29 min cycle · 5.4 km", which makes e.g. the 05:39 Bordeaux → Paris TGV and the
       09:10 to Nice (1 h 01 between them) a journey. The ride time is derived from the stored walking minutes
       (`cycleMinutesFromWalk`: street distance ≤ (walk − 3) · 75 m, so at most a minute conservative), so the data has one
       number per pair; the ETL stores pairs up to `TRANSFER_MAX_M` (the cycling range; walking minutes above 120 are only
       used by bike). That is 194 k pairs instead of 156 k: +0.1 MB (1.2 %) of gzipped transfer chunks, +1.2 MB (0.1 %) of
       city shards; search times unchanged.
     - **Walking across to a neighbouring city** (`packages/etl/src/core/crosswalk.ts`, `CROSS_WALK_MAX_MIN` in walk.ts): cities are
       the unit of a change, so a border pair such as Hendaye – Irun (two cities, ≈ 2 km between the stations) used to need the
       local train between them (Euskotren, a leg of its own) even where walking is as fast once the change is counted. Every pair
       of rail / coach stations of two different cities within a 45 min walk (≈ 2.4 km straight; local bus stops are left out so
       suburbs and villages are not all linked) is stored with the transfers of *both* cities (`CityFile.transfers` and the
       transfer chunks of both). The search boards, after an arrival in a city, also at the stations of its neighbours a walk
       away (`boardStations`; their chunks load once the arrival city's chunk names them, `boardCities` is called until it stops
       growing), the walk takes no leg (the legs-to-target pass carries a neighbour's distance over) and is never a transit
       ride. Walking across is a route option of its own, so the walk and the local train it competes with both reach the
       target, and `preferCrossChanges` keeps the one the setting prefers when they arrive within 15 min of each other
       (`CROSS_PREFER_MIN`): of two journeys with the same legs up to there, one walking from X to Y and one riding a leg from X
       that ends in Y or – a regional train or local bus, not the vehicle the walk catches – runs on through Y, "Walk" /
       "Cycle" keep the walk and "Transit" the ride; otherwise both stay (with "Transit" the walk is the fallback: no local
       service in time, or one much slower). A walk left out for the ride still beats slower journeys with more changes. Hendaye
       SNCF → Irun is a 38 min walk (Ficoba-Irun, Euskotren, 14 min); Bordeaux → Madrid, Tue 15 Dec, live data with these two
       pairs added: "Walk" shows TER → Hendaye 09:15, walk, Regional Irun 12:49 → Madrid 22:07 instead of the Euskotren 11:04
       to Irun, "Transit" the Euskotren; search time unchanged (1.6–1.9 s). The journeys list reads "Hendaye → Irún" for such
       a change.
     - **Transit transfers** ("Transit" in the settings, URL `xfer=transit`; `packages/shared/src/transit.ts`, ETL
       `packages/etl/src/urban/transit.ts` + `transit-extract.ts`, local buses `bus-transfer.ts`, both merged by
       `transit-transfers.ts`): a change between stations by metro, tram, light rail, suburban rail (RER, S-Bahn, Overground)
       or a direct local bus (see **Bus changes** below) where that beats walking, timed from the local timetables. An estimate from
       frequencies would not say whether a change works at 23:40 with a train every 15 min, so the ETL stores, per station pair,
       *day type* (Monday–Friday from a Wednesday, Saturday, Sunday of a reference week: the first whole week of the timetable
       window; feeds that end earlier are read for their last whole week) and *hour of the day* (local time of the moment the
       traveller is ready to leave the arrival station), the **worst case** over every minute of that hour: walk from the station to the stop
       (`walkMinutes` of the distance: 1.3 detour, 4.5 km/h, +3 min), wait (the full headway: the worst moment is just after a
       departure), ride, change lines (stops within 400 m: the walk + 3 min, 3 min at the same stop), walk to the other station
       (+3 min). It comes from a backward profile connection scan per target station over the city's connections of the day
       (plus the previous service day's trips past midnight and the next day's first trains); an hour in which the last train
       leaves counts the wait for the first one, beyond 5 h it has no value. In the app a change starting at minute m of hour h
       takes the best of that hour's value of its day type and of waiting for a later hour, into the next day's (`transitMinutes`; so the ready time at the other
       station never gets earlier for a later arrival, which the search's range maximum relies on: per departure station the
       arrivals' ready times are computed and a running maximum bounds the range that surely makes the departure), and the
       walk where that is faster (`changeAt`): at night, without service, the change is walked as with "Walk". Stations: per
       city up to 40 (long-distance first, then regional rail, coach and bus stations, by departures), pairs up to 15 km apart,
       local stops within 600 m of a station; a pair is stored only when transit beats walking in some hour, as
       [a, b, modes, 3 × bus hours, 3 × 24 minutes] (`TransitPair`; per day type and hour the faster of rail and bus, a bit per
       hour where it is the bus) in `CityFile.transit` (onward connections, journey details) and the transfer chunks (search;
       `TT_VERSION` 5; Saturday / Sunday stored as differences from the day type before, mostly 0). A day type with hardly
       any rail-bound service in the data (under a quarter of the busiest: a feed ending early) takes the worst of the others. Paris Montparnasse → Gare de Lyon: 39 min by metro all day (walk 75 min), walked at 01:00; Euston →
       Paddington 30 min (Underground), Berlin Hbf → Ostkreuz 29–35 min (S-Bahn); Bordeaux → Nice via Paris gets the 05:39 and
       07:12 TGVs (arriving 15:04 / 16:06 instead of 16:06 / 17:05 with walking). Rows show "≈39 min metro Montparnasse →
       Gare de Lyon" with a tooltip on how it is estimated. The timetables come from every intercity and local feed (trams,
       metros, funiculars of any feed; suburban rail (type 109) of any feed; heavy rail only from a city authority's feed of
       `urban-feeds.json`, e.g. RER / Transilien in Île-de-France, so no TGV counts as a transfer), cached per feed in
       `work/urban/transit/` (`TRANSIT_EXTRACT_VERSION`); `--no-transit` skips the stage.
       Coverage (build 20261016-2021): 12 313 pairs in 320 cities from 76 feeds, e.g. Paris, London, Berlin, Hamburg, München,
       Wien, Praha, Budapest, Warszawa, Bruxelles, Amsterdam, København, Stockholm, Oslo, Helsinki, Madrid, Barcelona, Lisboa,
       Roma, Milano, Napoli, Athína; not (yet) Kyiv or Marseille; cities without transit pairs keep walking. Cost: transfer chunks
       9.75 → 9.89 MB gz (+1.4 %), city shards +1.1 MB raw / +0.2 MB gz (0.1 %); build stage 14 min on the first run (extraction
       of every feed, gb-great-britain ≈ 1.5 min) and ≈ 4 min with the per-feed cache (profile scans ≈ 4 min, Paris and Berlin
       ≈ 25 s each); search (Node, all chunks loaded): reach with 1 change and journeys between a pair unchanged
       (Bordeaux → Nice 0.08–0.14 s), reach with 2 changes ≈ 17–20 % slower (Paris 5.9 → 6.9 s, Berlin 4.6 → 5.5 s).
     - **Bus changes** (part of "Transit"; ETL `packages/etl/src/urban/bus-transfer.ts`): local buses (every town's lines of
       the local-transport layer, i.e. exactly the buses the intercity network does not carry itself, so none counts twice)
       time a change between two stations of a city without any bus timetable in the search. The layer's extraction
       (`extract.ts`, `PatternTimes`, `EXTRACT_VERSION` 5) keeps per bus pattern the minutes from its first stop to each stop
       (from its representative trip) and the departures at its first stop on the reference Wednesday, Saturday and Sunday
       (every trip of its shape group, plus the trips of its route and direction with the same first and last stop: weekend
       trips often carry another shape id; `frequencies.txt` expanded). A pattern calling at a stop within 600 m of station A
       and later at one within 600 m of station B gives an option A → B: walk to the stop (`walkMinutes`, as for walking
       transfers), wait for the bus (its departures shifted by the ride to that stop), ride, walk to B; per pattern the stops
       with the shortest walk + ride. All options of a pair form one step function "ready at A at t → at B at EA(t)", so two
       lines (or variants) serving it combine their frequencies (a line found in two feeds counts once: same departures and
       ride); per day type and hour the worst case over its minutes is kept, the slower direction, 0 beyond 5 h (the last bus
       has gone) or on a day type without buses. Direct rides only: no change of bus (a direct line is what a visitor finds;
       the rail-bound scan covers the longer cross-city trips). The pairs are merged into the transit pairs hour by hour
       (`mergeBusPairs`: the faster of rail and bus, a bus-hour bit where it is the bus), so the search needs nothing new;
       the app labels the change "≈34 min local bus Hbf → ZOB" with a bus icon (`TransitMode.Bus` at that hour, else the
       rail modes). Stations: the transit candidates, which now include bus stations (a town's bus terminal and main stops,
       ranked after rail and coach stations), so towns without metro or tram get changes too. Examples (build
       20261018-1609, Wednesday unless noted): Ingolstadt Hbf → ZOB 36 min at noon, 37 at 18:00, 46 at 23:15, walked (52 min)
       at 01:00 and on Sunday noon (München → Geisenfeld via Ingolstadt offers "≈45 min local bus Hbf → ZOB" at 05:30 and
       ≈32 min in the afternoon); Santa Cruz de Tenerife Intercambiador → Hospital La Candelaria 24 min at noon, 38 at 21:30,
       walked (61 min) after 23:00; Bitburg ZOB → Bitburg-Erdorf 63 min at noon (47 on Saturday), walked (73) in the evening;
       Lisboa Oriente ↔ Marvila 37 min by train at noon, 52 by bus at 21:30. Sarajevo has a single station (no pair); the
       Metrotenerife feed ended in 2025, so Tenerife has no tram pairs. Coverage: 21 378 bus pairs in 920 cities from 65 529
       bus patterns near 49 679 candidate stations; with the rail-bound ones (18 542 pairs in 418 cities, more than before
       through the bus stations and the day types) 35 499 transit pairs in 1 104 cities, 20 210 of them by bus in some hour
       (before: 12 317 pairs in 321 cities). Cost: transfer chunks 9.78 → 10.82 MB gz (+1.04 MB, +11 %: ≈ 0.25 MB the bus
       pairs, the rest the day types; trunk unchanged, regional chunks +3–87 KB, median +28 KB, loaded only where a search
       changes), city shards +7.6 MB raw (+0.5 %), initial load unchanged. Stage time: bus pairs ≈ 1 min with the extraction
       cache (read 20 s, pairs 40 s; the whole transit stage ≈ 4 min), ≈ 20 min cold, where the stage now does the
       extraction of the local-transport layer (which then reads it from the cache); peak RSS 8.3 GB cold (DuckDB of the
       extraction), 4 GB warm. `node --import tsx src/urban/transit-transfers.ts <build>` (in `packages/etl`) recomputes the
       transit and bus pairs of an existing build and rewrites its city files and transfer chunks.
     - **Data** (`packages/shared/src/tt.ts`, written by the map-data stage, `src/transfers.ts`): every pattern and trip of the
       shards deduplicated (416 k patterns (a pattern per brand), 2.19 M trips; shards repeat a pattern for every city it calls at, ~3 M times), as gzipped
       varint chunks (version 2: a brand per pattern, names in `TtIndex.brands`): chunk 0 = the *trunk* (all long-distance trains and coaches of Europe, 1.1 MB gz) and 32 regions (k-d split of
       the cities by regional rail / bus departures, 0.08–0.36 MB gz each; a regional pattern is in every region it can be boarded
       in), plus per chunk a line file (corridor → segment codes, segments simplified to 100 m, 1e-4° coordinates; 4.7 MB gz in
       all) and `tt/index.json` (chunk of every city). 8 MB + 4.7 MB gz, 67 files. A search loads the trunk plus the regions of the
       cities where it changes; the worker keeps loaded chunks for later searches.
     - **Measured** (full build, Tue 20 Oct, desktop Node; chunk download excluded, decode included): Orléans k=1 0.6 s (9 chunks,
       2.4 MB), Berlin k=1 1.0 s (23 chunks, 5.9 MB), Paris k=1 1.2 s (26 chunks, 6.4 MB), Gien k=1 0.2 s; k=2: Bad Belzig 0.3 s,
       Gien 1.4 s, Berlin 4.9 s, Paris 5.5 s (1.2–1.4 M arrival events, ~100 MB worker memory, all 33 chunks). In the browser
       (production build, headless Chromium without GPU, local files): Orléans k=1 2.3 s for the first search (worker start, 13 chunks,
       lines included), Berlin k=1 2.9 s, Paris k=1 2.6 s, Gien 0.3 s with chunks cached, Berlin k=2 8.7 s; the list shows after the
       search, the lines (line files + GeoJSON, 1.1–1.5 s for k=1) follow. **Maximum k = 2**: one
       connection stays around a second on a desktop (a few seconds on a mid-range phone, off the main thread, results shown per
       round); two connections are fine from towns but take 5–15 s from big hubs (and then cover nearly all of Europe), so the
       dialog warns about it; a third round would load and scan everything for every origin and add little information.
   - `geo/<shard>.json` (~80 KB gzip on average): for each timetable shard, the corridors its patterns
     use (with segment geometry, for the selection highlight) and the stations it references
     (names/positions). Loaded together with the shard on a click. Highlighted lines are sized by the
     selection's own trips/day (the selected city's / pair's patterns, a journey leg = 1), not by the line's
     total traffic, and a pair is drawn from the first stop of each trip in the origin city.
   `manifest.json` points to `core.json` (`Manifest.mapdata`), the tile packs (`Manifest.packs`) and the transfer timetable (`Manifest.transfers`, `tt/index.json`).
   Rebuild just this stage for an existing build: `node --import tsx packages/etl/src/mapdata.ts <out>/<build>` (repacks the tiles too).

11. **Local transport** (`src/urban/`, formats in `packages/shared/src/urban.ts`) – metro, tram, light rail,
   funicular / cable car and local bus lines with their stops, a *display layer* beside the intercity network: it has
   no timetables, no cities and no shards (urban trips would multiply both), only lines and stops shown from
   zoom 10 / 11.6. Own pass over the cached feed zips (`work/cache/feeds`: the intercity feeds of `feeds.json` plus
   the extra ones of `urban-feeds.json`, ~60 city feeds such as IDFM, Madrid, Barcelona, Rome, Milan, Warsaw, Budapest,
   Prague, Helsinki, Lisbon…, downloaded into the same cache), its own in-memory DuckDB, per-feed results cached in
   `work/urban/feeds/*.json.gz`:
   - **Extraction** (`extract.ts`): route types 0/5/9xx tram, 1/12/400-402/405 metro, 6/7/13xx/1400 cable, 3/11/7xx bus
     (rail-replacement, school, shuttle and coach operators dropped). Per route and direction the most frequent
     shape (or headsign) plus up to two frequent variants, one representative trip each (a few trips per route, so
     `stop_times` is filtered down before it is read); trips per direction on a typical weekday (a Wednesday a week
     after the start date) give `tpd`, shown as "every ~10 min". Bus patterns also keep their ride minutes and the first
     departure of their trips on that Wednesday, Saturday and Sunday (`PatternTimes`, for the bus changes between stations,
     see "Transit transfers"; not part of the layer's tiles). **Buses**: every local bus route of every town, village
     and island, decided per route on the straight span of its longest pattern (`busExclusion`, `classify.ts`) so that
     no line is drawn twice: a route of a `feeds.json` feed whose buses the intercity network loads (and whose agency
     its filters let through, `urbanAgencies` rejects) is local only below that feed's `minBusKm` (15 km, TITSA 8 km)
     – exactly the trips the intercity loader drops; from it on the intercity network draws it. Routes of the extra
     local feeds, of feeds without buses in the intercity network and of the rejected city operators are local up to
     30 km (`LOCAL_BUS_MAX_KM`); longer ones are regional lines. Metro / tram / cable lines are kept anywhere.
   - **Alignment**: the feed's `shapes.txt` where there is one (simplified to 3 m); lines without shapes (all of
     DELFI, GB, CH, SE, …) are routed hop by hop between their stops on a tram / metro / light-rail track graph
     (`rail/urbanrail-graph-v1.bin`, Overture classes the intercity rail graph drops) – buses on the road graph
     (motorway…tertiary) – with a detour bound; ≥ 70 % routed hops make the alignment `rail` / `road`, else the
     line stays a straight stop-to-stop chain, drawn dashed (`g` = 3). Duplicates (the opposite direction, the same
     line in two feeds) are dropped by name + geometry overlap (`dedupeLines`).
   - **Stations** (`model.ts`): the stops are merged with the same `mergeStations` as the intercity stations
     (names, proximity, `parent_station`), "City, Stop" names lose the city (`stripCityName`), every station knows its
     lines. A station at an intercity station (≤ 90 m, or ≤ 350 m with the same normalised name) is flagged `x` and
     gets no dot or label of its own. **Adaptive merging over zoom**: stations are ranked by importance (lines ×
     mode × frequency) and each takes the first zoom level (10.5, 11.5 … 14.5) at which no more important station
     within ~24 px is already shown (`thinZooms`, buses 14 / 14.8 at 12 px), so a centre shows its hubs first and
     fills in as one zooms; a stop never appears before its first line. Lines have a first zoom too (`lineZoom`):
     metro 10 / 10.8 (≥ 100 trips per direction and day), tram 11.2 / 12 / 12.6, cable 12.5, buses 12.4 … 14.2 by frequency;
     a bus line shows earlier, from 11.6 (fully drawn by 12.2), where the map is sparse (`busLineZooms`: in order of frequency a line takes the
     first level at which every 160 px cell it crosses holds fewer than 6 lines), so a town's or an island's few lines
     appear with the city buses' busiest lines and a dense centre still fills in by frequency.
   - **Regions** (`regions.ts`): the layer is built region by region (web-mercator z6 tiles, ~400 km) so memory stays
     bounded (~100 k bus lines, ~0.8 M stops). Every feed is split while it is extracted: each pattern goes, with its
     stops, to every region whose square grown by 60 km its bounding box touches (`work/urban/regions/`, deleted
     afterwards). Each region is then built on its own (de-duplication, stations, zoom levels) and keeps what it owns:
     an alignment belongs to the region holding the centre of its bounding box, a station to the region holding its
     position, so each comes out once, decided with all the context it depends on (same-name lines, stops a few hundred
     metres away, busier lines in the same cells) inside the halo. The owned features are routed to every region whose
     tiles (plus buffer) they touch, and each region cuts only its own tiles: a tile at a seam holds both sides'
     features, none twice (tests in `test/urban-regions.test.ts`).
   - **Tiles**: two tile layers / vector sources, `urb-rail` at z10 (metro / tram / cable lines and the stops of
     stations with such a line; extent 16384 ≈ 2.4 m) and `urb-bus` at z11 (bus lines and bus-only stops; extent 8192), stored at
     one zoom only (`Manifest.urban`), non-empty tiles only (in the tile packs; the app answers the rest with an empty tile) and overzoomed by MapLibre.
     Lines are `ul` (mode, short name, feed colour clamped to a readable luminance, agency, description, tpd, first zoom, geometry quality),
     stops `us` (name, mode mask, line names, importance, first zoom, `x`).
   - **Web** (`map/urban.ts`, `ui/urbanpopup.ts`): drawn *below* the intercity network (land-coloured halo,
     thin, buses grey and thinner), fading in over 0.6 zoom levels after their own first zoom; labels (stop names from z12.4, line
     names along the line) sit below the intercity labels so those win collisions. A click / tap on a stop or line opens a small popup (line chips, modes,
     operator, frequency band); hover shows the name. The chip "Local transport" (on by default; the letter `t` in the URL `modes` parameter, e.g. `#modes=lrcb` when off)
     hides all of it. Nothing of this loads below zoom 10.
   Rebuild just this stage for an existing build: `node --import tsx packages/etl/src/urban/index.ts <out>/<build>`
   (repacks the tiles too; a few minutes with warm caches, ~25 min when the zips of all feeds must be re-read), or skip it with `--no-urban`.

12. **Coastline and lakes** – tile layer `base`: OSM land polygons + Natural Earth 10m lakes as gzipped vector tiles z2–z9
   (extent 8192 at z9 ≈ 6 m, overzoomed to z15), ~5.4k tiles / ~28 MB (`Manifest.basemap`). Tiles without land are missing (sea) and
   tiles entirely covered by land are missing too: they are *fill* entries of the packs, answered by the web app with a synthetic
   all-land tile. The tiles are built by `refresh-assets` as ONE R2 object (`basemap/tiles-v2.tar`); every build turns it into its
   `base` layer (see `.claude/skills/basemap/SKILL.md`).
13. **Tile packs** (`src/packs.ts`, format in `packages/shared/src/tilepack.ts`, stage `packs`, the last one) – Cloudflare's static
   assets allow 20k files per deployment and do not answer HTTP Range requests, so the tiles are not deployed one file each.
   The stages write each tile layer as ONE file (`<build>/layers/{base,net,net-m,urb-rail,urb-bus}.pack`, not deployed); the pack
   stage regroups them by area into `<build>/packs/<content hash>.pack`. A pack is a node of a quadtree (tile z/x/y) plus a
   band of tile zooms and holds every tile of its layers under the node within the band, behind a small binary index
   (layer, z, x, y, length; the tiles stay individually gzipped). Quadtree rule: a node takes the tiles under it from the first zoom
   its ancestors did not take; if they fit the target (default 384 KiB, `--pack-target-kb`) they are one pack, else the node keeps
   the lowest zooms that fit (at least its own zoom) and its four children split the rest – sparse areas get large packs over many
   zooms, dense cities small ones, the lowest zooms a few overview packs. The basemap, network and metro / tram layers share
   one quadtree (a view needs one or a few packs for all of them); the local buses (`urb-bus`, drawn from zoom 11.6) and `net-m`
   have their own, so lower views never download the bus tiles and the default view never `net-m`.
   `Manifest.packs` lists every pack (node, zoom band, hash; a node that is all land needs no file). The web app
   (`web/src/map/packs.ts`) downloads a pack once (in-flight requests shared, LRU of 64 MB) and serves each tile from it through
   the `etbmgz://pack/<layer>/{z}/{x}/{y}` protocol, so the MapLibre sources stay ordinary vector sources. Content-addressed
   names under the immutable `data/<build>/` path: a browser can never mix packs of two builds. Full build (Oct 2026): 12.1k tiles of the main
   set in 452 packs (2 of them all-land nodes without a file), 13.3k bus tiles in 270 packs (median 138 KiB, largest 383 KiB) and 159
   `net-m` tiles in 67 packs: 787 files, 125 MB, largest 914 KiB (a single z4 network tile that cannot be split). Build log line `packs: …`. Repack an existing build: `node --import tsx packages/etl/src/packs.ts <out>/<build>`.

Typical full build: ~150 feed files, ~920k stops → ~73k stations (served) in ~41k cities, ~125k corridors on ~176k line-graph segments, ~2.1M trips,
~2 GB in ~2.5k files, of them a few hundred tile packs (Cloudflare limit: 20k files per deployment); ~12 min on a 4-core machine with a warm DuckDB
(`--reuse-db`; ~75 min from scratch on a runner, see "Building from scratch"). The local-transport stage adds ~25 min when its per-feed caches are cold
(192 feeds with local lines: 97k alignments, of them 95k bus, 626k stations, 13.7k tiles / 44 MB gz, largest tile 87 KB; built in 87
regions, peak RSS 9.2 GB during the extraction, ~3 GB with warm caches).

## Running locally

```sh
pnpm install
# small subset (ids from packages/etl/feeds.json), output into packages/web/public/data
pnpm --filter @etbm/etl run build-data -- --out packages/web/public/data --feeds de-gtfsde-fv,de-gtfsde-rv,at-rail,ch-national,eu-flixbus
pnpm dev                       # http://localhost:5173

# full Europe (≈ 75 min from scratch, ~10 GB RAM, ~15 GB disk in ./work at the peak)
pnpm --filter @etbm/etl run build-data -- --out work/out
# rail/coach only
pnpm --filter @etbm/etl run build-data -- --out work/out --subset core
```

Useful flags: `--work <dir>` (cache/DuckDB, default `./work`), `--reuse-db` (skip download+load when
inputs are unchanged – handy when iterating on later stages), `--no-geometry`, `--no-basemap`, `--no-urban`,
`--assets <dir>` (default `work/assets`), `--extract-rail` (allow the slow Overture extraction locally),
`--start YYYY-MM-DD`, `--days 60`, `--stale-max-days N` (cap on stale feeds, default feeds.json `staleMaxDays`). A build report (stats per stage/country, sanity checks) is written to
`<work>/build-report.json`.

Without assets the ETL downloads GeoNames/Natural Earth itself; corridor geometry needs the rail and road graphs
(`pnpm --filter @etbm/etl run assets -- --only rail,road`, ~30 min each the first time, or download
`rail/rail-graph-v1.bin` / `road/road-graph-v1.bin` from R2 into `work/geometry/`), otherwise corridors are drawn as curves.

Tests: `pnpm test`, types: `pnpm typecheck`.

## Weekly refresh & deployment

- **`.github/workflows/build-deploy.yml`**, three jobs:
  1. `assets` – compares the R2 bucket's `version.json` with the stamp of the commit's code
     (`packages/etl/src/assets-version.ts`: `ASSETS_VERSION`, `COVERAGE_ID` and its boxes, the asset keys with their
     format versions). Missing or different → refresh needed. R2 unreadable → warning, no refresh.
  2. `refresh` – only then: runs `refresh-assets.yml` as a reusable workflow with all parts (see below; ~2 h from
     scratch, less with cached Overture extracts). If it fails, the run stops and nothing is deployed.
  3. `build-deploy` – *schedule* (Sundays 03:43 UTC) and *manual dispatch*: download assets from R2, run the full
     ETL, cache the output (`actions/cache`, keyed by a hash of the ETL/schema sources), build the web app, assemble
     `dist/site` (web + `data/` under `BASE_PATH`, repo variable, default `/`) and `wrangler deploy` (static-assets
     Worker without a script, `wrangler.jsonc`, live at https://trains.jonas.bike; the workers.dev address is
     disabled). Pushes do not run it. A dispatch with `rebuild` off reuses the cached data (web-only rebuild + redeploy,
     a few minutes); data is rebuilt only when no compatible cached data exists (ETL/schema code changed), when the assets were just refreshed,
     or when the cached data was built with other assets (`.assets-stamp` in the cached output vs the hash of
     `version.json`).
  - Dispatch inputs: `subset` (full/core), `rebuild`, `refresh_assets` (auto / always / never).
  - A keepalive step re-enables the workflow, since GitHub disables schedules in repositories
    without activity for 60 days.
  - So the assets heal themselves: the first run after a push that bumps `ASSETS_VERSION`, changes the coverage or an
    asset format – or the first run after the version check landed (no `version.json` yet) – refreshes R2 and rebuilds
    the data in the same run. Nobody has to run refresh-assets by hand. Bump `ASSETS_VERSION` whenever what an asset contains changes;
    `test/assets-version.test.ts` fails when a file that defines the assets (`ASSET_SOURCES`) changes until
    `ASSETS_SOURCE_HASH` is updated, so that is never forgotten silently.
- **`.github/workflows/refresh-assets.yml`** (called by build-deploy when needed, monthly, manual with inputs `only`
  and `build`): rebuilds the slow-changing inputs from public sources (`packages/etl/src/assets.ts`) and uploads them to
  the R2 bucket `eurotrainbusmap-assets`, see the table below. The parts not in `only` are downloaded from R2 and kept (a
  failed download stops the run). Only new or changed objects are uploaded, `manifest.json` next; then every object the
  new manifest does not list (an older format version, a retired file; the bucket is listed through the Cloudflare
  API) is deleted, so the bucket holds the current assets only and keeps no backups; `version.json` is written last –
  only when all parts were rebuilt or the bucket already matched the code. One refresh runs at a time (job concurrency
  group `r2-assets-refresh`). A manual run with `build` dispatches build-deploy (`rebuild=true`, `refresh_assets=never`)
  afterwards; build-deploy never dispatches refresh-assets (it calls it), so there are no loops.

### Build assets in R2

The weekly build downloads exactly the keys of the bucket's `manifest.json` into `work/assets/`. Every one of them can be
rebuilt from public sources by refresh-assets (`only` = the part name):

| key | part | what | source | size | without it the build… |
|---|---|---|---|---|---|
| `geonames/places-europe.tsv.gz` | `geonames` | places ≥ 1000 inhabitants with local names (cities) | GeoNames `cities1000.zip`, `countryInfo.txt`, `alternatenames/<CC>.zip` | 2 MB | builds it from GeoNames (~30 MB download) |
| `geonames/villages-europe.tsv.gz` | `geonames` | every populated place incl. villages (bus destinations) | GeoNames per-country dumps `<CC>.zip` | 21 MB | builds it from GeoNames (~110 MB download, ~1 min) |
| `basemap/borders.json`, `basemap/labels.json` | `basemap` | country borders, country labels | Natural Earth 10m / 50m | 0.3 MB | builds them from Natural Earth |
| `basemap/tiles-v2.tar` | `tiles` | land + lake vector tiles z2–9, the tile layer `base` of the packs | OSM land polygons (osmdata.openstreetmap.de, ~1 GB) + Natural Earth lakes | 31 MB | draws the coarse 1:50m land (warning) |
| `rail/rail-graph-v1.bin` | `rail` | rail routing graph | Overture Maps transportation (S3, ~30 min extraction) | 27 MB | draws rail lines as unsnapped curves (warning) |
| `rail/urbanrail-graph-v1.bin` | `urbanrail` | tram / metro track graph | Overture Maps (~25 min extraction) | 2 MB | draws local lines without shapes as dashed chords |
| `road/road-graph-v1.bin` | `road` | motorway…tertiary road graph | Overture Maps (~30 min extraction) | 114 MB | draws coach / bus lines as unsnapped curves (warning) |

**Coverage.** The area is defined once, in `packages/shared/src/coverage.ts`: `COVERAGE_BOXES` (Europe
[-25, 34, 45, 72] and the Canary Islands / Madeira / Morocco incl. Western Sahara [-19, 20.5, -0.9, 34]), the box around
them `MAP_BBOX` (point filters for GeoNames places and GTFS stops, basemap tiles, borders / labels, the web map's source
and pan bounds) and `COVERAGE_ID`. Assets record the coverage they were built for (the first line of the GeoNames files,
`coverage` in borders.json / labels.json, the basemap `index.json` and the graph headers), so after a coverage change a
build with old R2 assets still works: it rebuilds the GeoNames files and borders / labels from source by itself (~2 min),
and warns that the basemap tiles (no land outside the old box) and the graphs (unsnapped curves outside it) are stale.
In CI that does not happen: the coverage is part of the assets' stamp, so build-deploy refreshes R2 first. The Overture extraction takes the boxes, not the
enclosing box (that would add every road of Egypt and Arabia); cached extracts are named `<kind>-<COVERAGE_ID>-<release>`.

A first run of refresh-assets with all parts takes ~2 h (mostly the three Overture extractions; later runs within one
Overture release reuse the cached extracts). Changing a format means a new key (`RAIL_FORMAT`, `BASEMAP_TILES_KEY`):
it is in `ASSET_KEYS` (`src/assets-version.ts`), so the stamp changes, the next build-deploy refreshes R2 and that
refresh deletes the old key. `version.json` in the bucket: `{ assetsVersion, coverage, coverageBoxes, keys, builtAt,
commit, parts }` (`pnpm --filter @etbm/etl run assets-version -- --stamp | --check <file> | --hash`).

### Building from scratch

Nothing outside the repository and the R2 bucket is needed; every input is public:

1. Secrets `CLOUDFLARE_API_TOKEN` (Workers deploy + R2 read/write) and `CLOUDFLARE_ACCOUNT_ID`; optional repo variable `BASE_PATH`.
2. Run **build-deploy** (dispatch, `rebuild` on): without `version.json` in R2 it first runs refresh-assets with all
   parts (creates the bucket, uploads the assets, `manifest.json` and `version.json`); afterwards that runs monthly and
   whenever the code needs other assets.
3. Then, in the same run, the data build: on a fresh runner it downloads the assets, then every GTFS feed of
   `feeds.json`, the operator adapters' extra feeds (`packages/etl/operators/`) and `urban-feeds.json` (Transitous mirror,
   Mobility Database / operator URLs; no feed needs a key), and runs `build-data --subset full`. No local state is used:
   the DuckDB database, the feed cache and the per-feed local-transport / transit caches (`work/urban/`) all start empty
   (`--reuse-db`, `db-state.json`, `LOAD_VERSION` / `EXTRACT_VERSION` only matter for local iteration). Measured
   from scratch on 4 cores / 15 GB (fresh clone, empty work dir, CI command; Oct 2026): 75 min (download + load 12, the
   build stages 22, transit transfers 14, local transport 25; the transit stage now also extracts the local layer's feeds
   for the bus changes, about 20 min that the local-transport stage then saves by reading its cache), peak RSS 9.5 GB, `work/` 14.5 GB at its peak (the job frees
   runner disk first), output 2.0 GB / 14k files, site 14.1k files. The job's timeout is 240 min. Feeds and the start date
   (yesterday, Berlin) change from run to run, so two builds on different days differ by a few percent of trips.
   Without `geonames/villages-europe.tsv.gz` in R2 the build makes it from the GeoNames dumps itself (~1.5 min).

Secrets: `CLOUDFLARE_API_TOKEN` (Workers deploy + R2) and `CLOUDFLARE_ACCOUNT_ID`.

## Costs

Designed to run for free:

- **GitHub Actions** – free for public repositories (weekly ~50 min job, monthly asset refresh, plus a refresh when the
  asset code changes).
- **Cloudflare Workers static assets** – requests to static assets are free; ~2.7k files ≈ 2 GB per
  build (limits: 25 MiB per file, 20k files per deployment on the free plan).
- **Cloudflare R2** – ~200 MB stored, a handful of operations per week: well inside the free tier
  (10 GB storage, 1M class A / 10M class B ops per month, no egress fees).
- **Data sources** – free/open (Transitous mirror, Mobility Database, GeoNames, Natural Earth,
  Overture/OSM, OSM land polygons). Transitous is a community service: the pipeline downloads once a week with a
  descriptive User-Agent. Licences/attribution are listed in the app ("Data sources").
