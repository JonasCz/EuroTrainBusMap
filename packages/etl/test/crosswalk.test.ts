import { describe, expect, it } from "vitest";
import { CROSS_WALK_MAX_M, walkMinutes } from "@etbm/shared";
import { crossCityWalks } from "../src/core/crosswalk.ts";

describe("walks between stations of neighbouring cities", () => {
  // Hendaye SNCF, Irun Renfe (≈ 1.6 km), a station of Hendaye, a bus stop in Irun, a far town
  const pts = [
    { lon: -1.7826, lat: 43.3532, city: 0, ok: true },
    { lon: -1.7962, lat: 43.3427, city: 1, ok: true },
    { lon: -1.7810, lat: 43.3540, city: 0, ok: true },
    { lon: -1.7950, lat: 43.3430, city: 1, ok: false },
    { lon: -1.6, lat: 43.3, city: 2, ok: true },
  ];
  it("links rail / coach stations of different cities within a 45 min walk", () => {
    const w = crossCityWalks(pts);
    expect(w.map(([a, b]) => [a, b])).toEqual([[0, 1], [1, 2]]);
    const [, , m] = w[0]!;
    expect(m).toBeGreaterThanOrEqual(30);
    expect(m).toBeLessThanOrEqual(32);
  });
  it("stops at the cap", () => {
    expect(walkMinutes(CROSS_WALK_MAX_M)).toBe(45);
    expect(crossCityWalks(pts, 1000)).toEqual([]);
  });
});
