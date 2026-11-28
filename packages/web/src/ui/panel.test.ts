import { describe, expect, it } from "vitest";
import { bestRows } from "./panel.ts";

const MIN = 60_000;
/** A journey row: departs at `dep` minutes, takes `dur` minutes, has `legs` legs. */
const row = (id: string, dep: number, dur: number, legs = 1) => ({ id, journey: { depUtc: dep * MIN, arrUtc: (dep + dur) * MIN, legs: new Array(legs).fill(0) } });

describe("bestRows", () => {
  const a = row("a", 100, 300, 2); // arrives 400
  const b = row("b", 200, 180, 3); // arrives 380: earliest and fastest
  const c = row("c", 150, 250, 1); // arrives 400, direct
  const rows = [a, b, c];

  it("picks the earliest arrival, the fastest and the fewest changes", () => {
    const r = bestRows(rows, 0, false);
    expect(r.arr?.id).toBe("b");
    expect(r.dur?.id).toBe("b");
    expect(r.chg?.id).toBe("c");
  });

  it("breaks ties: later departure, earlier departure, earlier arrival", () => {
    const x = row("x", 100, 100, 2), y = row("y", 120, 80, 2), late = row("late", 100, 150, 2); // x and y arrive 200
    expect(bestRows([x, y, late], 0, false).arr?.id).toBe("y");
    const p = row("p", 100, 60, 1), q = row("q", 300, 60, 1); // both 60 min
    expect(bestRows([p, q, row("z", 0, 200, 1)], 0, false).dur?.id).toBe("p");
    const m = row("m", 100, 200, 1), n = row("n", 100, 100, 1); // both direct
    const t = row("t", 100, 50, 2);
    expect(bestRows([m, n, t], 0, false).chg?.id).toBe("n"); // n arrives first
  });

  it("leaves out a criterion that does not tell the rows apart", () => {
    const same = [row("s1", 0, 100, 2), row("s2", 50, 100, 2)];
    const r = bestRows(same, 0, false);
    expect(r.dur).toBeUndefined();
    expect(r.chg).toBeUndefined();
    expect(r.arr?.id).toBe("s1"); // arrives at 100, s2 at 150
    expect(bestRows([a], 0, false)).toEqual({});
    expect(bestRows([], 0, false)).toEqual({});
  });

  it("today only the journeys still to leave compete (all when none is)", () => {
    // at minute 160 only b (dep 200) is still to leave
    expect(bestRows(rows, 160 * MIN, true)).toEqual({});
    // at minute 120: b and c compete; c arrives 400, b 380
    const r = bestRows(rows, 120 * MIN, true);
    expect(r.arr?.id).toBe("b");
    expect(r.chg?.id).toBe("c");
    // everything has left: all compete again
    expect(bestRows(rows, 1000 * MIN, true).arr?.id).toBe("b");
  });
});
