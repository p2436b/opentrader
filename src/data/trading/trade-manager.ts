/*
 * Trade manager of a chart (the chart's trade panel and its click-to-trade modes): its settings and the rules it
 * trades by, kept apart from the chart so they can be tested.
 *
 * Market mode (Ctrl+Shift held, or the panel's Market button): the pointer sets the stop loss; a stop below the
 * market buys, above it sells; the take profit is the risk times the R:R; the quantity risks the panel's budget.
 * Pending mode (Ctrl+Alt held, or the Pending button): three clicks set the entry, the stop loss and the take
 * profit; a limit on the favourable side of the market, a stop beyond it.
 */
import { persisted } from "../persisted";
import { wholeLots, type Instrument } from "./capabilities";
import type { OrderType, Side, TradingPosition, TradingQuote } from "./types";

export type TradeManagerSettings = {
  /** The risk preset buttons, % of equity. */
  riskPresets: number[];
  /** Take profit at this many times the risk (0: no take profit). */
  rewardRisk: number;
  /** A fib (stop loss, entry, take profit levels) drawn on each trade placed from the panel. */
  fib: boolean;
  /** Take profit levels of the fib (1R, 2R…). */
  fibTargets: number;
  /** Only the panel's header shows. */
  collapsed: boolean;
};

export const RISK_PRESET_COUNT = 4;
export const MAX_FIB_TARGETS = 10;

export const DEFAULT_SETTINGS: TradeManagerSettings = {
  riskPresets: [0.5, 1, 1.5, 2],
  rewardRisk: 2,
  fib: true,
  fibTargets: 4,
  collapsed: false,
};

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

export function parseSettings(raw: string): TradeManagerSettings | undefined {
  const v = JSON.parse(raw) as Partial<TradeManagerSettings> | null;
  if (!v || typeof v !== "object") return undefined;
  const presets = Array.isArray(v.riskPresets) && v.riskPresets.length === RISK_PRESET_COUNT && v.riskPresets.every((p) => positive(p) && p <= 100)
    ? v.riskPresets
    : DEFAULT_SETTINGS.riskPresets;
  const targets = typeof v.fibTargets === "number" && Number.isInteger(v.fibTargets) && v.fibTargets >= 0 && v.fibTargets <= MAX_FIB_TARGETS
    ? v.fibTargets
    : DEFAULT_SETTINGS.fibTargets;
  return {
    riskPresets: presets,
    rewardRisk: typeof v.rewardRisk === "number" && Number.isFinite(v.rewardRisk) && v.rewardRisk >= 0 ? v.rewardRisk : DEFAULT_SETTINGS.rewardRisk,
    fib: typeof v.fib === "boolean" ? v.fib : DEFAULT_SETTINGS.fib,
    fibTargets: targets,
    collapsed: v.collapsed === true,
  };
}

const [settings, saveSettings] = persisted<TradeManagerSettings>("ot:trade-manager:settings", {
  parse: parseSettings,
  default: DEFAULT_SETTINGS,
  sync: true,
});

/** The fib drawn for each pending order placed from the panel, by order id: removed with the order when it goes
 *  unfilled. */
const [orderFibs, saveOrderFibs] = persisted<Record<string, string>>("ot:trade-manager:fibs", {
  parse: (raw) => {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"));
  },
  default: {},
});

export const tradeManager = {
  settings,
  update: (patch: Partial<TradeManagerSettings>) => saveSettings({ ...settings(), ...patch }),
  orderFibs,
  bindFib: (orderId: string, drawingId: string) => saveOrderFibs({ ...orderFibs(), [orderId]: drawingId }),
  unbindFib: (orderId: string) => {
    if (!(orderId in orderFibs())) return;
    const next = { ...orderFibs() };
    delete next[orderId];
    saveOrderFibs(next);
  },
};

type Prices = Pick<TradingQuote, "bid" | "ask" | "last">;
const bidOf = (q: Prices) => q.bid ?? q.last;
const askOf = (q: Prices) => q.ask ?? q.last;

/** A market order's side for a stop loss at `sl`: below the bid buys, above the ask sells; inside the spread, none. */
export function marketSide(sl: number, q: Prices): Side | null {
  const bid = bidOf(q);
  const ask = askOf(q);
  if (bid == null || ask == null) return null;
  if (sl < Math.min(bid, ask)) return "buy";
  if (sl > Math.max(bid, ask)) return "sell";
  return null;
}

/** The take profit `rr` times the risk away from the entry, on the profit side. */
export const takeProfitFor = (entry: number, sl: number, rr: number): number => entry + (entry - sl) * rr;

/** A pending order's side and type: a stop loss below the entry buys, above it sells; a limit on the favourable side
 *  of the market (a buy below the ask, a sell above the bid), a stop beyond it. None at the market or without a
 *  stop loss distance. */
export function pendingType(entry: number, sl: number, q: Prices): { side: Side; type: Extract<OrderType, "limit" | "stop"> } | null {
  if (sl === entry) return null;
  if (sl < entry) {
    const ask = askOf(q);
    if (ask == null || entry === ask) return null;
    return { side: "buy", type: entry < ask ? "limit" : "stop" };
  }
  const bid = bidOf(q);
  if (bid == null || entry === bid) return null;
  return { side: "sell", type: entry > bid ? "limit" : "stop" };
}

/** A take profit on the profit side of the entry (the side away from the stop loss). */
export const tpOnProfitSide = (entry: number, sl: number, tp: number): boolean => (sl < entry ? tp > entry : tp < entry);

/** Half of a quantity in whole lots, when both halves are tradable; null otherwise. */
export function halfQty(qty: number, inst: Instrument): number | null {
  const half = wholeLots(qty / 2, inst);
  if (half == null || half >= qty) return null;
  const rest = Number((qty - half).toFixed(10));
  if (inst.qtyMin != null && rest < inst.qtyMin - 1e-9) return null;
  return half;
}

/** The stop of a position is short of its entry (or missing): breakeven would take risk off. */
export const needsBreakeven = (p: Pick<TradingPosition, "side" | "avgPrice" | "stopLoss">): boolean =>
  p.stopLoss == null || (p.side === "buy" ? p.stopLoss < p.avgPrice : p.stopLoss > p.avgPrice);

export type FibLevel = { coeff: number; role: "sl" | "mid" | "entry" | "tp" };

/** Levels of a trade's fib drawn from the entry (1) to the stop loss (0): the middle, then a take profit level at each
 *  whole R beyond the entry (TP1 at 2, TP2 at 3…). */
export function fibLevels(targets: number): FibLevel[] {
  const out: FibLevel[] = [
    { coeff: 0, role: "sl" },
    { coeff: 0.5, role: "mid" },
    { coeff: 1, role: "entry" },
  ];
  for (let i = 1; i <= targets; i++) out.push({ coeff: i + 1, role: "tp" });
  return out;
}
