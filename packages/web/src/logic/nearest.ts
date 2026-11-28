/** The city nearest to a position ("Use my location"). */

/** Cities farther away than this are not offered (km). */
export const NEAREST_MAX_KM = 150;

/** Great-circle distance in km (haversine). */
export function distanceKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * The index of the city to start from at (`lon`, `lat`): among the cities within 150 km, the one minimising
 * (distance + 5 km) / importance – a hub 12 km away beats a suburban stop 1 km away, a town 2 km away beats a hub 40 km
 * away. Undefined when no city is within 150 km.
 */
export function nearestCity(cities: readonly { lon: number; lat: number; importance: number }[], lon: number, lat: number): number | undefined {
  let best: number | undefined;
  let bestScore = Infinity;
  for (let i = 0; i < cities.length; i++) {
    const c = cities[i]!;
    const d = distanceKm(lon, lat, c.lon, c.lat);
    if (d > NEAREST_MAX_KM) continue;
    const score = (d + 5) / Math.max(c.importance, 0.05);
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return best;
}
