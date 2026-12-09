import { describe, expect, it, vi } from "vitest";

vi.mock("../../kv", () => ({
  getItem: () => null,
  setItem: () => {},
  onExternalChange: () => () => {},
}));

import { ANY_INSTRUMENT, type Instrument } from "../capabilities";
import { DEFAULT_SETTINGS, fibLevels, halfQty, marketSide, needsBreakeven, parseSettings, pendingType, takeProfitFor, tpOnProfitSide } from "../trade-manager";

const quote = { bid: 100, ask: 101, last: 100.5 };
const lots = (p: Partial<Instrument>): Instrument => ({ ...ANY_INSTRUMENT, ...p });

describe("marketSide", () => {
  it("buys with the stop below the bid and sells with it above the ask", () => {
    expect(marketSide(99, quote)).toBe("buy");
    expect(marketSide(102, quote)).toBe("sell");
  });
  it("has no side for a stop inside the spread", () => {
    expect(marketSide(100.5, quote)).toBeNull();
    expect(marketSide(100, quote)).toBeNull();
  });
  it("uses the last price without a bid and ask", () => {
    expect(marketSide(99, { bid: null, ask: null, last: 100 })).toBe("buy");
    expect(marketSide(99, { bid: null, ask: null, last: null })).toBeNull();
  });
});

describe("takeProfitFor", () => {
  it("is the risk times the R:R on the profit side", () => {
    expect(takeProfitFor(100, 98, 2)).toBe(104);
    expect(takeProfitFor(100, 103, 1.5)).toBe(95.5);
  });
});

describe("pendingType", () => {
  it("buys at a limit under the ask and at a stop over it", () => {
    expect(pendingType(99, 98, quote)).toEqual({ side: "buy", type: "limit" });
    expect(pendingType(103, 102, quote)).toEqual({ side: "buy", type: "stop" });
  });
  it("sells at a limit over the bid and at a stop under it", () => {
    expect(pendingType(102, 103, quote)).toEqual({ side: "sell", type: "limit" });
    expect(pendingType(98, 99, quote)).toEqual({ side: "sell", type: "stop" });
  });
  it("has no type at the market or without a stop distance", () => {
    expect(pendingType(101, 100, quote)).toBeNull();
    expect(pendingType(100, 101, quote)).toBeNull();
    expect(pendingType(99, 99, quote)).toBeNull();
  });
});

describe("tpOnProfitSide", () => {
  it("wants the take profit away from the stop", () => {
    expect(tpOnProfitSide(100, 98, 103)).toBe(true);
    expect(tpOnProfitSide(100, 98, 99)).toBe(false);
    expect(tpOnProfitSide(100, 102, 97)).toBe(true);
    expect(tpOnProfitSide(100, 102, 100)).toBe(false);
  });
});

describe("halfQty", () => {
  it("halves to whole lots", () => {
    expect(halfQty(30_000, lots({ qtyStep: 1000, qtyMin: 1000 }))).toBe(15_000);
    expect(halfQty(3000, lots({ qtyStep: 1000, qtyMin: 1000 }))).toBe(1000);
  });
  it("refuses when a half would be under the minimum", () => {
    expect(halfQty(1000, lots({ qtyStep: 1000, qtyMin: 1000 }))).toBeNull();
    expect(halfQty(1500, lots({ qtyStep: 500, qtyMin: 1000 }))).toBeNull();
  });
});

describe("needsBreakeven", () => {
  it("is true while the stop is short of the entry or missing", () => {
    expect(needsBreakeven({ side: "buy", avgPrice: 100, stopLoss: 98 })).toBe(true);
    expect(needsBreakeven({ side: "buy", avgPrice: 100, stopLoss: 100 })).toBe(false);
    expect(needsBreakeven({ side: "sell", avgPrice: 100, stopLoss: 102 })).toBe(true);
    expect(needsBreakeven({ side: "sell", avgPrice: 100, stopLoss: 99 })).toBe(false);
    expect(needsBreakeven({ side: "sell", avgPrice: 100, stopLoss: null })).toBe(true);
  });
});

describe("fibLevels", () => {
  it("has the stop at 0, the entry at 1 and a take profit at each R", () => {
    expect(fibLevels(2).map((l) => [l.coeff, l.role])).toEqual([[0, "sl"], [0.5, "mid"], [1, "entry"], [2, "tp"], [3, "tp"]]);
  });
});

describe("parseSettings", () => {
  it("keeps valid values and replaces the others with the defaults", () => {
    expect(parseSettings(JSON.stringify({ riskPresets: [1, 2, 3, 4], rewardRisk: 3, fib: false, fibTargets: 2, collapsed: true })))
      .toEqual({ riskPresets: [1, 2, 3, 4], rewardRisk: 3, fib: false, fibTargets: 2, collapsed: true });
    expect(parseSettings(JSON.stringify({ riskPresets: [1, -2], rewardRisk: -1, fibTargets: 99 }))).toEqual(DEFAULT_SETTINGS);
  });
});
