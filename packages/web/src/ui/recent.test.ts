import { beforeEach, describe, expect, it } from "vitest";
import { clearRecents, loadRecents, rememberPair, rememberPlace } from "./recent.ts";

const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
const net = { slug: names, bySlug: new Map(names.map((n, i) => [n, i])) };

function fakeStorage(): void {
  const m = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe("recent searches", () => {
  beforeEach(fakeStorage);

  it("remembers places newest first, without duplicates, at most 8", () => {
    for (let i = 0; i < 10; i++) rememberPlace(net, i);
    rememberPlace(net, 5);
    const p = loadRecents(net).places;
    expect(p).toHaveLength(8);
    expect(p.slice(0, 3)).toEqual([5, 9, 8]);
    expect(new Set(p).size).toBe(8);
  });

  it("remembers pairs (at most 6) and both places", () => {
    rememberPair(net, 0, 1);
    rememberPair(net, 2, 3);
    rememberPair(net, 0, 1);
    const r = loadRecents(net);
    expect(r.pairs).toEqual([[0, 1], [2, 3]]);
    expect(r.places).toEqual([0, 1, 2, 3]);
    for (let i = 0; i < 8; i++) rememberPair(net, i, i + 1);
    expect(loadRecents(net).pairs).toHaveLength(6);
    expect(loadRecents(net).pairs[0]).toEqual([7, 8]);
  });

  it("drops slugs this build does not know, and pairs of one city", () => {
    localStorage.setItem("etbm.recent", JSON.stringify({ v: 1, pairs: [["a", "zz"], ["b", "b"], ["c", "d"]], places: ["zz", "e"] }));
    expect(loadRecents(net)).toEqual({ pairs: [[2, 3]], places: [4] });
    rememberPair(net, 1, 1);
    expect(loadRecents(net).pairs).toEqual([[2, 3]]);
  });

  it("clears, and survives garbage and missing storage", () => {
    rememberPair(net, 0, 1);
    clearRecents();
    expect(loadRecents(net)).toEqual({ pairs: [], places: [] });
    localStorage.setItem("etbm.recent", "{nope");
    expect(loadRecents(net).places).toEqual([]);
    delete (globalThis as Record<string, unknown>).localStorage;
    expect(() => { rememberPlace(net, 1); clearRecents(); }).not.toThrow();
    expect(loadRecents(net).pairs).toEqual([]);
  });
});
