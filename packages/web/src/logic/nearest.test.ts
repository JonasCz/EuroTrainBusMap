import { describe, expect, it } from "vitest";
import { distanceKm, nearestCity } from "./nearest.ts";

describe("nearestCity", () => {
  it("measures great-circle distances", () => {
    expect(distanceKm(0, 0, 0, 1)).toBeCloseTo(111.2, 0);
    expect(distanceKm(2.35, 48.85, 2.35, 48.85)).toBe(0);
  });

  it("prefers a hub a little farther away over a suburb stop next door", () => {
    // 0.108° of latitude ≈ 12 km
    const cities = [
      { lon: 10, lat: 50, importance: 0.05 }, // suburb stop, 1 km
      { lon: 10, lat: 50.108, importance: 0.9 }, // hub, 12 km
    ];
    expect(nearestCity(cities, 10, 50.009)).toBe(1);
  });

  it("prefers a town close by over a hub 40 km away", () => {
    const cities = [
      { lon: 10, lat: 50.018, importance: 0.3 }, // town, 2 km
      { lon: 10, lat: 50.36, importance: 1 }, // hub, 40 km
    ];
    expect(nearestCity(cities, 10, 50)).toBe(0);
  });

  it("finds nothing farther than 150 km", () => {
    expect(nearestCity([{ lon: 10, lat: 52, importance: 1 }], 10, 50)).toBeUndefined();
    expect(nearestCity([], 10, 50)).toBeUndefined();
  });
});
