/**
 * Static data format produced by the ETL (packages/etl) and consumed by the
 * frontend (packages/web). Everything is plain JSON served as static files
 * under `<BASE_PATH>/data/`, so the site can be hosted anywhere.
 *
 * Layout:
 *   data/manifest.json            Manifest (small, fetched with no-cache)
 *   data/<build>/network.json     NetworkFile – cities, stations, corridors (loaded on start)
 *   data/<build>/calendars.json   CalendarsFile – shared service-day bitmasks
 *   data/<build>/city/<id>.json   CityFile – timetable data for one city (loaded on click)
 *   data/<build>/basemap/*.json   GeoJSON basemap layers (borders, country labels)
 *   data/<build>/packs/<hash>.pack  every vector tile (basemap land / lakes, network, local transport) in geographic
 *                                 tile packs, see tilepack.ts and Manifest.packs
 *   data/<build>/core.json, geo/, shard/, sched/, tt/   map data and timetables (netmap.ts, tt.ts)
 *   data/<build>/attribution.json AttributionFile
 *
 * Conventions:
 *   - Coordinates are [lon, lat] rounded to 5 decimals (≈1 m).
 *   - Ids are dense integers (array indices) unless stated otherwise.
 *   - Times are minutes after midnight of the *service day* in the trip's
 *     timezone (may exceed 1440 for trips running past midnight).
 */

import type { PackedNetwork } from "./pack.ts";

export const SCHEMA_VERSION = 3;

/** Service categories. Bit flags so several can be combined in masks. */
export const Cat = {
  /** Long-distance / high-speed / international rail (ICE, IC, EC, TGV, RJ, night trains…) */
  LongDistance: 1,
  /** Regional / suburban heavy rail (RE, RB, S-Bahn, TER, R, Os…) */
  Regional: 2,
  /** Intercity coach (FlixBus, BlaBlaCar, national coach operators) */
  Coach: 4,
  /** Regional / intercity bus (non-urban, connects different towns) */
  Bus: 8,
} as const;
export type CatBit = (typeof Cat)[keyof typeof Cat];

/** Extra flags on a route/trip. */
export const Flag = {
  /** Night train / overnight service. */
  Night: 2,
  /**
   * Booking caveat: a reservation-only service (SNCF "car à réservation", trip category CRE: an Intercités or
   * TER line run by coach, sold on request) that the usual booking sites may not offer. Shown with a note.
   */
  ReservationOnly: 4,
} as const;

/**
 * Boarding / alighting restrictions of a pattern stop (Pattern.limits): GTFS stop_times pickup_type / drop_off_type 1
 * ("no pickup" / "no drop off"). A ride from stop i to stop j needs boarding at i and alighting at j; the vehicle
 * still calls (or passes) at a restricted stop. Examples: Eurostar / Nightjet / ICE stops in the Netherlands
 * (no domestic travel), coaches with cabotage restrictions.
 */
export const StopLimit = {
  /** passengers cannot board here (drop-off only) */
  NoBoarding: 1,
  /** passengers cannot alight here (boarding only) */
  NoAlighting: 2,
} as const;

/** Flags that carry a booking caveat (kept on Route.flags, see bookingCaveat in the web app). */
export const CAVEAT_FLAGS = Flag.ReservationOnly;

export interface Manifest {
  schema: number;
  /** Build id, used as directory name for versioned data. */
  build: string;
  /** ISO timestamp of when the ETL ran. */
  generatedAt: string;
  /** First service day covered by calendars (YYYY-MM-DD). Day index 0. */
  startDate: string;
  /** Number of days covered by calendar bitmasks. */
  days: number;
  stats: Record<string, number>;
  /**
   * Progressive map data (see netmap.ts): when present the client starts from
   * `<build>/core.json` and the vector tiles listed here instead of network.json.
   */
  mapdata?: { version: number; core: string; tiles: import("./netmap.ts").TileIndex };
  /** Where every vector tile is: the tile packs of the build (tilepack.ts). */
  packs?: import("./tilepack.ts").TilePacks;
  /** Transfer timetable for connections with changes (see tt.ts): `<build>/<index>` is a TtIndex. */
  transfers?: { version: number; index: string };
  /** Land / lake vector tiles (tile layer `base` of the packs); without it the web app falls back to basemap/{land,lakes}.json. */
  basemap?: BasemapInfo;
  /** Local transport (metro / tram / local bus) vector tiles, see urban.ts; absent in builds without the layer. */
  urban?: import("./urban.ts").UrbanInfo;
}

export interface City {
  id: number;
  name: string;
  /** ISO 3166-1 alpha-2 */
  country: string;
  /** Representative point (population-weighted / main station). */
  lon: number;
  lat: number;
  population: number;
  /**
   * Importance 0..1 used for label/marker level of detail; combines
   * population and amount of service. Rank 1 = Paris/Berlin-level hubs.
   */
  importance: number;
  /** Union of Cat bits served at this city. */
  cats: number;
  /** Indices into NetworkFile.stations. */
  stations: number[];
  /** IANA timezone. Index into NetworkFile.timezones. */
  tz: number;
  /**
   * Shard holding this city's CityFile: `<build>/shard/<shard>.json` is a
   * CityShardFile. Undefined → stand-alone file `<build>/city/<id>.json`.
   */
  shard?: number;
}

export interface Station {
  id: number;
  city: number;
  name: string;
  lon: number;
  lat: number;
  /** Union of Cat bits served at this station. */
  cats: number;
  /** Average departures per day at this station (all categories), for level of detail. */
  tpd?: number;
}

/**
 * A corridor is a drawable edge between two stations that are consecutive stops of at least one
 * trip (inside a city as well as between cities). Geometry follows the railway/road where known;
 * otherwise (`snapped` false) it is an approximate alignment, drawn dashed.
 */
export interface Corridor {
  id: number;
  /** station ids, a < b */
  a: number;
  b: number;
  /** Polyline [lon,lat][] from station a to station b. */
  coords: [number, number][];
  /** Union of Cat bits running on this corridor. */
  cats: number;
  /** Average trips per day in both directions per category, keyed by Cat bit. */
  tpd: Partial<Record<CatBit, number>>;
  /** Whether geometry is snapped to real infrastructure (true) or an approximate alignment (false). */
  snapped: boolean;
  /**
   * Line-graph segments covered by this corridor, in travel order from a to b
   * (see NetworkFile.segments). A reversed traversal is encoded as −(id+1).
   * When present, `coords` is the concatenation of these segments.
   */
  segs?: number[];
}

/**
 * A drawable piece of track/road shared by one or more corridors (line graph):
 * each piece of geometry exists once, with the traffic of all corridors on it.
 * Segments are oriented so that straight continuations keep their direction.
 */
export interface Segment {
  id: number;
  coords: [number, number][];
  /** Union of Cat bits of the corridors using the segment (cats, tpd, snapped are aggregates). */
  cats: number;
  /** Sum of trips per day (both directions) of all corridors using it, per Cat bit. */
  tpd: Partial<Record<CatBit, number>>;
  snapped: boolean;
}

export interface NetworkFile {
  schema: number;
  build: string;
  timezones: string[];
  cities: City[];
  stations: Station[];
  corridors: Corridor[];
  /** Line-graph segments (see Segment, Corridor.segs); filled by expandNetwork. */
  segments?: Segment[];
  /**
   * Optional continuation files (paths relative to the build directory, e.g.
   * "network-1.json"), each a NetworkPart. Used when the network would exceed
   * the static host's per-file size limit. Load them all and append their
   * arrays, in order, to `stations` / `corridors` (ids stay dense and global).
   */
  parts?: string[];
  /**
   * Compact columnar encoding of cities/stations/corridors (see pack.ts). When
   * present, the three arrays above are empty; call `expandNetwork(file)` (or
   * `unpackNetwork(file.packed)`) after loading, before using them.
   */
  packed?: PackedNetwork;
}

/** Continuation of NetworkFile.stations / .corridors (see NetworkFile.parts). */
export interface NetworkPart {
  stations?: Station[];
  corridors?: Corridor[];
}

export interface CalendarsFile {
  startDate: string;
  days: number;
  /** Each entry is a base64-encoded little-endian bitmask, bit i = runs on day startDate+i. */
  masks: string[];
}

/** A route/line as shown to users (e.g. "ICE 597", "RE 1", "FlixBus N123"). */
export interface Route {
  /** Display name, e.g. "ICE", "RE 7", "Flixbus 044". */
  name: string;
  /** Operator / agency name. */
  agency: string;
  cat: CatBit;
  flags: number;
  /** Hex colour without '#', if provided by the feed. */
  color?: string;
  /**
   * Brand of an operator that names its routes only by where they run ("Paris-Gare-de-Lyon/Marseille-St-Charles"
   * → "Frecciarossa"), set by an operator adapter of the ETL (packages/etl/operators); see routeBrand.
   */
  brand?: string;
  /**
   * Page where the operator publishes this timetable, for feeds generated from it (packages/etl/generators: no GTFS
   * exists, the ETL reads the operator's web page); the app links it from the trip so travellers can check the source.
   */
  src?: string;
  /** When the ETL read that page (ISO time, UTC, e.g. "2026-10-19T17:53:12Z"): shown with the link ("retrieved 19 Oct 2026"). */
  srcAt?: string;
  /**
   * The timetable of this route's feed is out of date: its service ended on this day (YYYY-MM-DD) – a feed that ran
   * out, or a generated feed whose source page is stale. The ETL keeps such a feed (within a cap, see
   * packages/etl/src/gtfs/validity.ts) by repeating its last weekly pattern over the build window; the app shows
   * "Timetables out of date — expired 15 Jul 2025" wherever the route appears.
   */
  expired?: string;
}

/**
 * A stop pattern: ordered list of (station, arrival offset, departure offset)
 * relative to the trip's start time. Consecutive stops in the same city are kept
 * (they are distinct stations), so callers must handle them.
 */
export interface Pattern {
  route: number; // index into CityFile.routes
  /** Station ids, in travel order. */
  stations: number[];
  /** Arrival offsets (minutes from trip start), same length as stations. */
  arr: number[];
  /** Departure offsets (minutes from trip start), same length as stations. */
  dep: number[];
  /** Corridor id of every hop between consecutive stops (length = stations.length − 1; −1 for a hop that never runs). */
  corridors: number[];
  /** Headsign / final destination text. */
  headsign: string;
  /**
   * Restricted stops only (absent when every stop allows boarding and alighting): flat pairs [stop index, StopLimit bits].
   * The first stop's alighting and the last stop's boarding are never listed (meaningless). See canBoard / canAlight.
   */
  limits?: number[];
  /**
   * Index of the run's full stop list in the schedule file (ScheduleFile.runs), when `stations` leaves stops out
   * (buses: stops in places too small to be a destination, the other stops of a town served by its main stop).
   */
  run?: number;
}

/** A stop listed in a schedule (ScheduleFile.stops): name, position and city id (−1: none, not a destination). */
export type MinorStop = [name: string, lon: number, lat: number, city: number];

/**
 * A concrete trip = pattern + start time + calendar.
 * Tuple for compactness: [patternIdx, startMinutes, calendarIdx, tripShortName?]
 * startMinutes is minutes after service-day midnight in tz `tz` of the route
 * (CityFile.patternTz[patternIdx]).
 */
export type Trip = [pattern: number, start: number, calendar: number, number?: string];

/**
 * Everything needed to answer questions about one city:
 *  - where can I go (downstream cities of patterns through this city),
 *  - timetables to any other city,
 *  - connections onward from this city (by loading the destination's CityFile).
 * Contains all patterns that *call at* this city (with their full stop list,
 * so "train started at X" and arrival at any downstream city is available).
 */
export interface CityFile {
  city: number;
  routes: Route[];
  patterns: Pattern[];
  /** Timezone index (NetworkFile.timezones) per pattern. */
  patternTz: number[];
  trips: Trip[];
  /**
   * Walking transfer minutes between stations of this city (`walkMinutes`, packages/shared/src/walk.ts):
   * [fromStation, toStation, minutes][], every pair within `TRANSFER_MAX_M` (walking or cycling range; the web
   * app applies the cap of the chosen mode, `changeMinutes`, so minutes may exceed `WALK_MAX_MIN`); a pair missing
   * here is too far apart and has no transfer. Same-station minimum is `minTransfer`. Also the walks between a rail /
   * coach station of this city and one of a neighbouring city within `CROSS_WALK_MAX_M` (Hendaye – Irun; stored in
   * both cities' files), so a change may walk across to the next city.
   */
  transfers: [number, number, number][];
  /**
   * Transit transfers between stations of this city (packages/shared/src/transit.ts): TransitPairs [stationA, stationB,
   * modes, bus hours per day type, 24 hourly worst-case minutes (0 = no service) per day type (Monday–Friday, Saturday,
   * Sunday)][] with stationA < stationB, for pairs where metro / tram / suburban rail or a local bus beats walking in
   * some hour. Missing when the city has none.
   */
  transit?: number[][];
  minTransfer: number;
}

/**
 * The full stop list of a run (Pattern.run): only needed for a trip's schedule, so it is kept out of the
 * timetable shards and loaded on demand.
 *  - via: the stops left out of the pattern, flat quadruples [next, stop, arr, dep] in travel order: the stop
 *    lies before pattern stop `next` (`stations.length`: after the last one); `stop` indexes ScheduleFile.stops;
 *    arr / dep are offsets like Pattern.arr / dep (negative before the first pattern stop).
 *  - at: pattern stops served at another stop than the pattern's station (the real stop behind a town's main
 *    stop): flat pairs [k, stop].
 */
export interface ScheduleRun {
  via?: number[];
  at?: number[];
}

/**
 * Full stop lists of the runs of SCHEDULE_GROUP consecutive timetable shards (`sched/<shard / SCHEDULE_GROUP>.json`),
 * or of a stand-alone city file (`sched/c<id>.json`).
 */
export interface ScheduleFile {
  stops: MinorStop[];
  runs: ScheduleRun[];
}

/** Timetable shards per schedule file. */
export const SCHEDULE_GROUP = 4;

/** Path (relative to the build) of the schedule file of a city's timetable. */
export function scheduleFile(city: { id: number; shard?: number }): string {
  return city.shard === undefined ? `sched/c${city.id}.json` : `sched/${Math.floor(city.shard / SCHEDULE_GROUP)}.json`;
}

/** Several neighbouring cities' CityFiles in one file (see City.shard). */
export interface CityShardFile {
  /** Keyed by city id (as string). */
  cities: Record<string, CityFile>;
}

export interface AttributionFile {
  /**
   * `retrieved`: when the ETL read a source it generates a feed from (ISO time, UTC; generated feeds only).
   * `expired`: the source's timetable ran out on this day (YYYY-MM-DD; its last pattern is repeated, see Route.expired);
   * `expiredParts`: for a source of several files of which only some are out of date, their names.
   */
  sources: { name: string; license: string; url?: string; attribution?: string; retrieved?: string; expired?: string; expiredParts?: string[] }[];
}

/** StopLimit bits of stop `i` of a pattern (`limits`: Pattern.limits). */
export function stopLimit(limits: readonly number[] | undefined, i: number): number {
  if (!limits) return 0;
  for (let k = 0; k + 1 < limits.length; k += 2) if (limits[k] === i) return limits[k + 1]!;
  return 0;
}

/** Whether passengers may board at stop `i` of the pattern (it continues and boarding is not restricted). */
export function canBoard(p: { stations: readonly number[]; limits?: readonly number[] }, i: number): boolean {
  return i < p.stations.length - 1 && !(stopLimit(p.limits, i) & StopLimit.NoBoarding);
}

/** Whether passengers may alight at stop `i` of the pattern (not the first stop, alighting not restricted). */
export function canAlight(p: { stations: readonly number[]; limits?: readonly number[] }, i: number): boolean {
  return i > 0 && !(stopLimit(p.limits, i) & StopLimit.NoAlighting);
}

/** Helpers shared by ETL and web. */
export function hasCat(mask: number, cat: number): boolean {
  return (mask & cat) !== 0;
}

/**
 * OSM-derived basemap vector tiles (layers `land`, `lake`): tile layer `base` of the tile packs (tilepack.ts), whose
 * fill entries are tiles entirely covered by land; tiles without an entry are sea.
 */
export interface BasemapInfo {
  version: number;
  minzoom: number;
  maxzoom: number;
  bounds: [number, number, number, number];
}

/** `index.json` of the R2 basemap tiles asset (ETL only): flat x,y pairs per zoom. */
export interface BasemapIndex {
  version: number;
  minzoom: number;
  maxzoom: number;
  /** tiles that have a file */
  tiles: Record<string, number[]>;
  /** topmost tiles completely covered by land without lakes (no file; descendants are land too) */
  land: Record<string, number[]>;
  /** [xmin, ymin, xmax, ymax] the tiles were cut for (absent in tiles of the Europe-only box [-25, 34, 45, 72]) */
  bounds?: [number, number, number, number];
  /** `COVERAGE_ID` of that area (packages/shared/src/coverage.ts) */
  coverage?: string;
}
