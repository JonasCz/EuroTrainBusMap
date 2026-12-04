/**
 * Walks between stations of two different, neighbouring cities (a border pair such as Hendaye – Irun, twin towns):
 * every pair of rail or coach stations of different cities within CROSS_WALK_MAX_M (a 45 min walk, see
 * packages/shared/src/walk.ts). They are stored with the transfers of both cities (CityFile.transfers), so the search
 * of connections with changes can change between the two cities on foot, instead of only by the local train or bus
 * between them. Local bus stops are left out: villages and suburbs a short walk apart would all be linked.
 */
import { CROSS_WALK_MAX_M, walkMinutes } from "@etbm/shared";
import { GridIndex, haversine } from "../util/geo.ts";

export interface CrossPoint {
  lon: number;
  lat: number;
  city: number;
  /** a rail or coach station (only these are linked) */
  ok: boolean;
}

/** [i, j, walking minutes] for every eligible pair of points of different cities within `maxM` (i < j). */
export function crossCityWalks(points: CrossPoint[], maxM = CROSS_WALK_MAX_M): [number, number, number][] {
  const idx = points.map((p, i) => (p.ok ? i : -1)).filter((i) => i >= 0);
  const grid = new GridIndex(idx.map((i) => points[i]!.lon), idx.map((i) => points[i]!.lat), 0.05);
  const out: [number, number, number][] = [];
  for (let a = 0; a < idx.length; a++) {
    const p = points[idx[a]!]!;
    for (const b of grid.within(p.lon, p.lat, maxM * 1.05)) {
      if (b <= a) continue;
      const q = points[idx[b]!]!;
      if (q.city === p.city) continue;
      const d = haversine(p.lon, p.lat, q.lon, q.lat);
      if (d <= maxM) out.push([idx[a]!, idx[b]!, walkMinutes(d)]);
    }
  }
  return out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}
