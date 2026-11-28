/**
 * Recent searches: the places and the pairs the viewer looked at, remembered in localStorage (newest first).
 * Slugs are stored (`net.slug`), not city ids, which change between data builds. Storage may be missing or full (private
 * mode): everything then silently does nothing and the app works without recents.
 */
import type { Net } from "../data/net.ts";

const KEY = "etbm.recent";
const MAX_PAIRS = 6;
const MAX_PLACES = 8;

type Slugs = Pick<Net, "slug" | "bySlug">;
interface Stored {
  v: 1;
  pairs: [string, string][];
  places: string[];
}

/** Recents resolved to city ids, newest first. */
export interface Recents {
  pairs: [number, number][];
  places: number[];
}

function read(): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Stored> | null;
    if (v && v.v === 1) {
      const str = (x: unknown): x is string => typeof x === "string";
      return {
        v: 1,
        pairs: Array.isArray(v.pairs) ? v.pairs.filter((p): p is [string, string] => Array.isArray(p) && str(p[0]) && str(p[1])).map((p) => [p[0], p[1]]) : [],
        places: Array.isArray(v.places) ? v.places.filter(str) : [],
      };
    }
  } catch {
    /* no storage, or garbage */
  }
  return { v: 1, pairs: [], places: [] };
}

function write(s: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* no storage */
  }
}

/** The remembered pairs and places that exist in this data build (unknown slugs are dropped). */
export function loadRecents(net: Slugs): Recents {
  const s = read();
  const id = (slug: string) => net.bySlug.get(slug);
  const pairs: [number, number][] = [];
  for (const [a, b] of s.pairs) {
    const x = id(a), y = id(b);
    if (x !== undefined && y !== undefined && x !== y) pairs.push([x, y]);
  }
  return { pairs, places: s.places.map(id).filter((x): x is number => x !== undefined) };
}

/** Remember a place as the newest (at most 8, no duplicates). */
export function rememberPlace(net: Slugs, city: number): void {
  const slug = net.slug[city];
  if (!slug) return;
  const s = read();
  s.places = [slug, ...s.places.filter((p) => p !== slug)].slice(0, MAX_PLACES);
  write(s);
}

/** Remember a pair as the newest (at most 6, no duplicates); both places are remembered too. */
export function rememberPair(net: Slugs, from: number, to: number): void {
  const a = net.slug[from], b = net.slug[to];
  if (!a || !b || a === b) return;
  const s = read();
  s.pairs = [[a, b] as [string, string], ...s.pairs.filter((p) => p[0] !== a || p[1] !== b)].slice(0, MAX_PAIRS);
  s.places = [a, b, ...s.places.filter((p) => p !== a && p !== b)].slice(0, MAX_PLACES);
  write(s);
}

/** Forget everything. */
export function clearRecents(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* no storage */
  }
}
