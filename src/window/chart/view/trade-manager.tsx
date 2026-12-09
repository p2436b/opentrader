/*
 * The trade manager of a chart: a panel over the chart (the risk budget and its presets, the R:R, the Market /
 * Pending / Close all buttons and the chart's positions and orders, each with breakeven, half and close) and two
 * click-to-trade modes sized on the risk budget (rules in data/trading/trade-manager.ts):
 *  - market: Ctrl+Shift held (or the Market button, for one click): the stop loss follows the pointer, a click buys
 *    or sells at the market with the take profit at the R:R;
 *  - pending: Ctrl+Alt held (or the Pending button): clicks set the entry, the stop loss and the take profit, then a
 *    limit or stop order is placed. Esc cancels; releasing the keys before the first click too.
 * A trade placed so gets a fib (stop loss, entry, take profit levels) when the panel's fib is on; a pending order's
 * fib follows the order and goes with it when it is cancelled unfilled.
 */
import { For, Show, createEffect, createMemo, createRoot, createSignal, onCleanup, type JSX } from "solid-js";
import type { MouseEventParams, Time } from "lightweight-charts";
import { defaultStyleFor } from "lightweight-charts-drawing/core/specs";
import type { Drawing, LevelDef } from "lightweight-charts-drawing/core/types";
import { showConfirm } from "../../../components/Dialogs";
import { broker, focusPane } from "../../../data/trading/broker";
import { halfQty, fibLevels, marketSide, needsBreakeven, pendingType, takeProfitFor, tpOnProfitSide, tradeManager, type FibLevel } from "../../../data/trading/trade-manager";
import { tradingUi, type TicketDraft } from "../../../data/trading/trading-ui";
import { type OrderRequest, type OrderType, type Side, type TradingOrder, type TradingPosition } from "../../../data/trading/types";
import { cachedSymbolSessions } from "../../../data/session";
import { intervalSeconds } from "../../../data/interval";
import { translate, translatePlural } from "../../../i18n/translator";
import { buildTicket, quotePrice, resolveDraft, riskValue } from "../../trading/ticket";
import { fmtMoney, parsePositive, tickDecimals } from "../../trading/format";
import { fmtPl, fmtPrice, fmtQty, orderTypeText, plTone, snapToTick } from "../trading-lines-model";
import { type ChartCx } from "./context";

/** The plot of the chart's price pane, in the trading layer. */
export type PlotBox = { plotLeft: number; plotRight: number; hostW: number; top: number; height: number };

const ENTRY_COLOR = "#ff9800";
const SL_COLOR = "#f23645";
const TP_COLOR = "#089981";
const MID_COLOR = "#787b86";
/** Rows of the panel's list; the rest are counted under it. */
const LIST_ROWS = 6;
/** The fib starts this many bars after the last bar and is this many wide. */
const FIB_OFFSET_BARS = 2;
const FIB_WIDTH_BARS = 8;
/** A pending order placed from the panel shows in the broker's list within this time, or its fib goes. */
const BIND_MS = 15_000;
/** A cancellation the broker reported this recently explains a fib's order leaving the list. */
const CANCEL_MS = 10_000;
/** A refused action's message stays in the panel this long. */
const NOTICE_MS = 6_000;

/** The keyboard: one state for every chart (a held chord arms the focused chart's mode). */
const [keys, setKeys] = createSignal({ ctrl: false, shift: false, alt: false });
let keysInstalled = 0;
const readKeys = (e: KeyboardEvent) => setKeys({ ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
const releaseKeys = () => setKeys({ ctrl: false, shift: false, alt: false });
function installKeys(): () => void {
  if (keysInstalled++ === 0) {
    document.addEventListener("keydown", readKeys, true);
    document.addEventListener("keyup", readKeys, true);
    window.addEventListener("blur", releaseKeys);
    document.addEventListener("visibilitychange", releaseKeys);
  }
  return () => {
    if (--keysInstalled > 0) return;
    document.removeEventListener("keydown", readKeys, true);
    document.removeEventListener("keyup", readKeys, true);
    window.removeEventListener("blur", releaseKeys);
    document.removeEventListener("visibilitychange", releaseKeys);
  };
}
const marketChord = () => keys().ctrl && keys().shift && !keys().alt;
const pendingChord = () => keys().ctrl && keys().alt && !keys().shift;
// A chord places one market order; live submission is async, so the next waits for the keys to be released.
let marketSubmitted = false;
createRoot(() => createEffect(() => { if (!marketChord()) marketSubmitted = false; }));

/** A trade the panel would place, or why it cannot. */
type Plan = {
  side: Side | null;
  type: OrderType;
  entry: number | null;
  stop: number;
  takeProfit: number | null;
  qty: number | null;
  risk: number | null;
  request: OrderRequest | null;
  error: string | null;
};

/** What a pending mode has set so far: stage 1 waits for the entry, 2 the stop loss, 3 the take profit. */
type Pending = { stage: 1 | 2 | 3; entry: number | null; stop: number | null; type: "limit" | "stop" | null; side: Side | null; byButton: boolean };

const fibColor = (role: FibLevel["role"]) => (role === "sl" ? SL_COLOR : role === "entry" ? ENTRY_COLOR : role === "tp" ? TP_COLOR : MID_COLOR);

export function createTradeManager(cx: ChartCx, o: {
  on: () => boolean;
  askCancel: (order: TradingOrder, run: () => void) => void;
  askClose: (pos: TradingPosition, run: () => void) => void;
}) {
  const paneId = cx.paneId;
  onCleanup(installKeys());
  const settings = tradeManager.settings;
  const symbol = () => cx.props.symbol ?? "";
  const caps = () => broker.capabilities(paneId);
  const ccy = () => broker.currency(paneId);
  /** This chart's quote (the broker quotes the focused chart). */
  const quote = () => {
    const q = broker.quote();
    return q && q.symbol.toUpperCase() === symbol().toUpperCase() ? q : null;
  };
  const tick = (): number | null => {
    const t = cachedSymbolSessions(symbol())?.mintick ?? quote()?.minTick ?? null;
    return t != null && Number.isFinite(t) && t > 0 ? t : null;
  };
  const chartLive = () => !!cx.props.active && cx.props.shown !== false && o.on();

  // ── Modes ──────────────────────────────────────────────────────────────
  const [marketArmed, setMarketArmed] = createSignal(false);
  const [pending, setPending] = createSignal<Pending | null>(null);
  /** A finished or cancelled pending mode re-arms only once its keys are released. */
  let pendingLocked = false;
  const marketOn = createMemo(() => o.on() && pending() === null && (marketArmed() || (marketChord() && chartLive())));
  const [cursor, setCursor] = createSignal<number | null>(null);

  const cancelPending = () => {
    setPending(null);
    pendingLocked = pendingChord();
  };
  const disarm = () => {
    setMarketArmed(false);
    cancelPending();
  };
  createEffect(() => {
    if (!o.on()) disarm();
  });
  // The chord arms the focused chart's pending mode; released before the entry is clicked, it disarms it.
  createEffect(() => {
    const held = pendingChord();
    const p = pending();
    if (!held) {
      pendingLocked = false;
      if (p?.stage === 1 && !p.byButton) setPending(null);
      return;
    }
    if (!p && !pendingLocked && chartLive()) setPending({ stage: 1, entry: null, stop: null, type: null, side: null, byButton: false });
  });
  createEffect(() => {
    if (!marketOn() && !pending()) setCursor(null);
  });
  let lastSymbol = cx.props.symbol;
  createEffect(() => {
    if (cx.props.symbol !== lastSymbol) {
      lastSymbol = cx.props.symbol;
      disarm();
    }
  });
  const onEsc = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || (!marketArmed() && !pending())) return;
    e.preventDefault();
    e.stopPropagation();
    disarm();
  };
  window.addEventListener("keydown", onEsc, true);
  onCleanup(() => window.removeEventListener("keydown", onEsc, true));

  const toggleMarket = () => {
    const next = !marketArmed();
    cancelPending();
    setMarketArmed(next);
    if (next) focusPane(paneId);
  };
  const togglePending = () => {
    setMarketArmed(false);
    if (pending()) return cancelPending();
    focusPane(paneId);
    setPending({ stage: 1, entry: null, stop: null, type: null, side: null, byButton: true });
  };

  // ── Plans ──────────────────────────────────────────────────────────────
  /** The budget in money: a % of the equity, or cash. */
  const budgetCash = (): number | null => {
    const b = tradingUi.riskBudget();
    const v = parsePositive(b.value);
    if (v == null) return null;
    if (b.mode === "cash") return v;
    const eq = broker.equity();
    return eq > 0 ? (eq * v) / 100 : null;
  };

  /** The order of a stop loss at `stop`: at the market (entry null), or a limit / stop at `entry`. */
  const plan = (stop: number, entry: number | null, takeProfit: number | null | "rr"): Plan => {
    broker.version();
    const type: OrderType = entry === null ? "market" : "limit";
    const none = (error: string, more: Partial<Plan> = {}): Plan => ({ side: null, type, entry, stop, takeProfit: null, qty: null, risk: null, request: null, error, ...more });
    if (!symbol()) return none(translate("No symbol is selected"));
    const tradability = broker.tradability();
    if (!tradability.ok) return none(tradability.text || tradability.title);
    const t = tick();
    if (t == null) return none(translate("Tick size is unavailable"));
    const q = quote();
    if (!q) return none(translate("Market price is unavailable"));
    let side: Side;
    let orderType: OrderType;
    let at: number;
    if (entry === null) {
      const s = marketSide(stop, q);
      if (!s) return none(translate("Move the stop away from the market price"));
      const e = quotePrice(q, s);
      if (e == null || !Number.isFinite(e)) return none(translate("Market price is unavailable"));
      side = s;
      orderType = "market";
      at = e;
    } else {
      const pt = pendingType(entry, stop, q);
      if (!pt) return none(translate("Stop loss must differ from the entry, and the entry from the market price"));
      side = pt.side;
      orderType = pt.type;
      at = entry;
    }
    const tp = takeProfit === "rr" ? (settings().rewardRisk > 0 ? snapToTick(takeProfitFor(at, stop, settings().rewardRisk), t) : null) : takeProfit;
    const base: Partial<Plan> = { side, type: orderType, entry: at, takeProfit: tp };
    const c = caps();
    if (!c.orderTypes.includes(orderType) || !c.brackets) return none(translate("This broker does not support this order with a stop loss"), base);
    const cash = budgetCash();
    if (cash == null) return none(translate("Enter a valid risk budget"), base);
    const instrument = broker.instrument(paneId);
    if (!Number.isFinite(instrument.pointValue) || instrument.pointValue <= 0) return none(translate("Symbol value data is unavailable"), base);
    const dec = tickDecimals(t) ?? 2;
    const price = (v: number) => v.toFixed(dec);
    const draft: TicketDraft = {
      symbol: symbol(),
      side,
      orderType,
      qty: "",
      limitPrice: orderType === "limit" ? price(at) : "",
      stopPrice: orderType === "stop" ? price(at) : "",
      tpOn: tp !== null,
      takeProfit: tp !== null ? price(tp) : "",
      slOn: true,
      stopLoss: price(stop),
      editing: null,
      paneId,
      qtyType: "riskUsd",
      risk: String(cash),
    };
    const resolved = resolveDraft(draft, q, { tick: t, decimals: Math.max(2, dec), balance: broker.equity(), pointValue: instrument.pointValue, instrument });
    const qty = parsePositive(resolved.qty);
    if (qty == null) return none(translate("Risk budget is below the broker's minimum volume"), base);
    const built = buildTicket(resolved, q, instrument, { tick: t, rules: c });
    if (typeof built === "string") return none(built, { ...base, qty });
    const risk = riskValue(resolved, q, instrument.pointValue);
    if (risk == null || risk > cash + Math.max(1e-8, cash * 1e-10)) return none(translate("Calculated volume would exceed the risk budget"), { ...base, qty, risk });
    return { ...(base as Plan), stop, qty, risk, request: built, error: null };
  };

  /** What the pointer would place now. */
  const preview = createMemo((): Plan | null => {
    const at = cursor();
    if (at === null) return null;
    if (marketOn()) return plan(at, null, "rr");
    const p = pending();
    if (!p || p.stage === 1 || p.entry === null) return null;
    if (p.stage === 2) return plan(at, p.entry, null);
    return p.stop === null ? null : plan(p.stop, p.entry, at);
  });

  // ── Fibs ───────────────────────────────────────────────────────────────
  const drawingOf = (id: string): Drawing | undefined => cx.props.drawings?.find((d) => d.id === id);
  /** Bar times of the fib: after the last bar. */
  const fibTimes = (): [number, number] | null => {
    const last = cx.latestBar();
    if (!last) return null;
    const n = cx.raw.length;
    const step = intervalSeconds(cx.props.interval ?? "") ?? (n > 1 ? (cx.raw[n - 1].time as number) - (cx.raw[n - 2].time as number) : 60);
    const t0 = last.time as number;
    return [t0 + FIB_OFFSET_BARS * step, t0 + (FIB_OFFSET_BARS + FIB_WIDTH_BARS) * step];
  };
  const fibPoints = (entry: number, stop: number, times: [number, number]) => [
    { time: times[0], price: entry },
    { time: times[1], price: stop },
  ];
  const drawFib = (entry: number, stop: number): string | null => {
    if (!settings().fib) return null;
    const times = fibTimes();
    if (!times) return null;
    // Lines only: no level values, prices or texts.
    const levels: LevelDef[] = fibLevels(settings().fibTargets).map((l) => ({ coeff: l.coeff, color: fibColor(l.role), visible: true, width: 1 }));
    const style = { ...defaultStyleFor("fib-retracement"), levels, width: 1, showCoeffs: false, showPrices: false, showText: false, fillBackground: false };
    return cx.edits.placeDrawing({ kind: "fib-retracement", points: fibPoints(entry, stop, times), style } as never) || null;
  };
  const removeFib = (id: string) => {
    if (drawingOf(id)) cx.edits.removeDrawing(id);
  };

  /** Fibs of pending orders sent but not yet in the broker's list. */
  type Awaited = { drawingId: string; side: Side; type: OrderType; price: number; known: Set<string>; timer: number };
  let awaited: Awaited[] = [];
  const orderList = () => (o.on() ? broker.orders(paneId).filter((x) => x.kind === "order") : []);
  const orderPrice = (x: TradingOrder) => (x.type === "limit" ? x.limitPrice : x.stopPrice);
  const awaitOrder = (drawingId: string, side: Side, type: OrderType, price: number) => {
    const a: Awaited = {
      drawingId,
      side,
      type,
      price,
      known: new Set(orderList().map((x) => x.id)),
      timer: window.setTimeout(() => {
        // Never showed: refused on the way.
        awaited = awaited.filter((x) => x !== a);
        removeFib(drawingId);
      }, BIND_MS),
    };
    awaited.push(a);
  };
  const recentCancels: { price: number | null; at: number }[] = [];
  onCleanup(broker.onEvent((e) => {
    if (e.symbol.toUpperCase() !== symbol().toUpperCase()) return;
    if (e.kind === "cancelled") recentCancels.push({ price: e.price, at: Date.now() });
    if (e.kind === "rejected" && awaited.length) {
      const a = awaited.pop()!;
      window.clearTimeout(a.timer);
      removeFib(a.drawingId);
    }
  }));
  onCleanup(() => awaited.forEach((a) => window.clearTimeout(a.timer)));
  const gone = new Map<string, number>();
  /** The price each fib's order was last seen at: a cancellation at it is the order's. */
  const seenAt = new Map<string, number>();
  onCleanup(() => gone.forEach((h) => window.clearTimeout(h)));
  createEffect(() => {
    const list = orderList();
    if (!o.on()) return;
    const t = tick() ?? 0;
    // A new order of an awaited fib: the fib is its own.
    for (const a of [...awaited]) {
      const match = list.find((x) => !a.known.has(x.id) && x.side === a.side && x.type === a.type && Math.abs((orderPrice(x) ?? NaN) - a.price) <= t / 2 + 1e-12);
      if (!match) continue;
      window.clearTimeout(a.timer);
      awaited = awaited.filter((x) => x !== a);
      tradeManager.bindFib(match.id, a.drawingId);
    }
    const byId = new Map(list.map((x) => [x.id, x]));
    for (const [orderId, drawingId] of Object.entries(tradeManager.orderFibs())) {
      const d = drawingOf(drawingId);
      if (!d) continue;
      const order = byId.get(orderId);
      if (order) {
        const h = gone.get(orderId);
        if (h !== undefined) {
          window.clearTimeout(h);
          gone.delete(orderId);
        }
        // The order moved: its fib follows.
        const entry = orderPrice(order);
        const stop = order.stopLoss;
        if (entry != null) seenAt.set(orderId, entry);
        if (entry != null && stop != null && (d.points[0]?.price !== entry || d.points[1]?.price !== stop)) {
          cx.edits.updateDrawing({ ...d, points: [{ ...d.points[0], price: entry }, { ...d.points[1], price: stop }] } as Drawing);
        }
        continue;
      }
      if (gone.has(orderId)) continue;
      // Gone from the list: cancelled (its fib goes) or filled (its fib stays with the position). The cancellation
      // may be reported after the list changes, so it is looked for a moment later.
      gone.set(orderId, window.setTimeout(() => {
        gone.delete(orderId);
        const now = Date.now();
        const at = seenAt.get(orderId);
        seenAt.delete(orderId);
        const cancelled = recentCancels.some((c) => now - c.at < CANCEL_MS && (c.price == null || at == null || Math.abs(c.price - at) <= t / 2 + 1e-12));
        recentCancels.splice(0, recentCancels.length, ...recentCancels.filter((c) => now - c.at < CANCEL_MS));
        tradeManager.unbindFib(orderId);
        if (cancelled) removeFib(drawingId);
      }, 2_000));
    }
  });

  // ── Placing ────────────────────────────────────────────────────────────
  /** Why the last action did nothing, shown in the panel for a moment. */
  const [notice, setNotice] = createSignal<string | null>(null);
  let noticeTimer: number | undefined;
  const refuse = (message: string) => {
    window.clearTimeout(noticeTimer);
    setNotice(message);
    noticeTimer = window.setTimeout(() => setNotice(null), NOTICE_MS);
  };
  onCleanup(() => window.clearTimeout(noticeTimer));
  const place = (p: Plan): boolean => {
    if (!p.request) {
      if (p.error) refuse(p.error);
      return false;
    }
    focusPane(paneId);
    if (broker.place(p.request) === null) return false;
    if (p.entry !== null) {
      const fib = drawFib(p.entry, p.stop);
      if (fib && p.type !== "market" && p.side) awaitOrder(fib, p.side, p.type, p.entry);
    }
    return true;
  };

  /** A click at `price` in a mode. */
  const clickAt = (price: number) => {
    setCursor(price);
    if (marketOn()) {
      const byKeys = !marketArmed();
      setMarketArmed(false);
      if (byKeys && marketSubmitted) return;
      if (place(plan(price, null, "rr")) && byKeys) marketSubmitted = true;
      return;
    }
    const p = pending();
    if (!p) return;
    if (p.stage === 1) return setPending({ ...p, stage: 2, entry: price });
    const q = quote();
    if (p.stage === 2) {
      const pt = q && p.entry !== null ? pendingType(p.entry, price, q) : null;
      if (!pt) return refuse(translate("Stop loss must differ from the entry, and the entry from the market price"));
      return setPending({ ...p, stage: 3, stop: price, type: pt.type, side: pt.side });
    }
    if (p.entry === null || p.stop === null) return;
    if (!tpOnProfitSide(p.entry, p.stop, price)) return refuse(translate("Take profit must be on the profit side of the entry"));
    // The market may have crossed the entry since the stop loss was set: a limit would turn into a stop.
    const now = q ? pendingType(p.entry, p.stop, q) : null;
    if (!now || now.type !== p.type) {
      refuse(translate("The market crossed the entry: the order type changed, the order was not placed"));
      return cancelPending();
    }
    place(plan(p.stop, p.entry, price));
    cancelPending();
  };

  // ── Panel actions ──────────────────────────────────────────────────────
  const positions = () => (o.on() ? broker.positions(paneId) : []);
  const closeAll = () => {
    const list = positions();
    if (!list.length) return;
    showConfirm({
      title: "Close all positions",
      text: translatePlural(list.length, { one: "Close {0} position of this symbol?", other: "Close {0} positions of this symbol?" }, list.length),
      mainText: "Close",
      cancelText: "Cancel",
      intent: "danger",
      onConfirm: () => {
        for (const p of positions()) broker.closePosition(null, paneId, p.id);
      },
    });
  };
  const halfPosition = (p: TradingPosition) => {
    const half = caps().partialClose ? halfQty(p.qty, broker.instrument(paneId)) : null;
    if (half == null) return refuse(translate("This position cannot be split in half"));
    broker.closePosition(half, paneId, p.id);
  };
  const breakeven = (p: TradingPosition) => {
    if (!caps().positionBrackets) return refuse(translate("This broker cannot change the stop loss of a position"));
    if (!needsBreakeven(p)) return;
    broker.setPositionBrackets(p.takeProfit, p.avgPrice, paneId, p.id);
  };
  /** Half an order: cancelled and placed again for half its quantity (a broker may not change an order's quantity);
   *  its fib goes to the new order. */
  const halfOrder = (x: TradingOrder) => {
    const half = halfQty(x.qty, broker.instrument(paneId));
    const price = orderPrice(x);
    if (half == null || price == null || (x.type !== "limit" && x.type !== "stop")) return refuse(translate("This order cannot be split in half"));
    const fib = tradeManager.orderFibs()[x.id];
    tradeManager.unbindFib(x.id);
    broker.cancel(x.id, paneId);
    focusPane(paneId);
    broker.place({ symbol: symbol(), side: x.side, type: x.type, qty: half, limitPrice: x.limitPrice, stopPrice: x.stopPrice, takeProfit: x.takeProfit, stopLoss: x.stopLoss });
    if (fib) awaitOrder(fib, x.side, x.type, price);
  };

  // ── Layer ──────────────────────────────────────────────────────────────
  function TradeManagerLayer(props: { box: PlotBox; epoch: number }): JSX.Element {
    let panelEl: HTMLDivElement | undefined;
    const yOf = (price: number | null): number | null => {
      void props.epoch;
      if (price === null || !cx.series) return null;
      const y = cx.series.priceToCoordinate(price);
      if (y === null || y < 0 || y > props.box.height) return null;
      return props.box.top + y;
    };
    const active = () => marketOn() || pending() !== null;

    // The pointer's price, while a mode is on.
    createEffect(() => {
      void props.epoch;
      cx.chartReady();
      const chart = cx.chart;
      if (!chart) return;
      const onMove = (param: MouseEventParams<Time>) => {
        if (!active()) return;
        const pane = (param as { paneIndex?: number }).paneIndex ?? 0;
        const t = tick();
        const height = chart.paneSize(cx.mainPane()).height;
        if (!param.point || pane !== cx.mainPane() || t == null || !cx.series || param.point.y < 0 || param.point.y > height) return setCursor(null);
        const price = cx.series.coordinateToPrice(param.point.y);
        setCursor(price == null ? null : snapToTick(price as number, t));
      };
      chart.subscribeCrosshairMove(onMove);
      onCleanup(() => chart.unsubscribeCrosshairMove(onMove));
    });

    // Clicks of a mode: on the price pane, not on the panel, a line's chip or a drawing. The press is the mode's (the
    // chart neither pans nor selects); a drag places nothing.
    createEffect(() => {
      cx.chartReady();
      if (!cx.chart) return;
      let press: { id: number; x: number; y: number; moved: boolean } | null = null;
      let swallow = false;
      const priceAt = (e: PointerEvent | MouseEvent): number | null => {
        const target = e.target;
        if (e.button !== 0 || !(target instanceof Element) || !cx.host.contains(target) || panelEl?.contains(target)) return null;
        if (target.closest(".ot-trd-chip, .ot-trd-buysell, [data-drawing-id], button, input, select, textarea, [role='button']")) return null;
        const b = props.box;
        const rect = cx.host.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const t = tick();
        if (x < b.plotLeft || x >= b.plotRight || y < b.top || y >= b.top + b.height || !cx.series || t == null) return null;
        const price = cx.series.coordinateToPrice(y - b.top);
        return price == null ? null : snapToTick(price as number, t);
      };
      const down = (e: PointerEvent) => {
        press = null;
        swallow = false;
        if (!active() || (e.pointerType !== "mouse" && e.pointerType !== "pen") || priceAt(e) === null) return;
        press = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
        swallow = true;
        e.preventDefault();
        e.stopPropagation();
      };
      const move = (e: PointerEvent) => {
        if (press && e.pointerId === press.id && !press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) >= 3) press.moved = true;
      };
      const up = (e: PointerEvent) => {
        const start = press;
        press = null;
        if (!start || start.id !== e.pointerId) return;
        e.stopPropagation();
        if (start.moved || !active()) return;
        const price = priceAt(e);
        if (price !== null) clickAt(price);
      };
      // The mouse events of a press the mode took.
      const mouse = (e: MouseEvent) => {
        // A double click in a mode is two of its clicks (Ctrl+double click would collapse the pane).
        if (e.type === "dblclick") {
          if (active() && priceAt(e) !== null) e.stopPropagation();
          return;
        }
        if (!swallow) return;
        e.stopPropagation();
        if (e.type === "click") swallow = false;
      };
      const cancel = () => { press = null; };
      window.addEventListener("pointerdown", down, true);
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", cancel, true);
      for (const t of ["mousedown", "mouseup", "click", "dblclick"] as const) window.addEventListener(t, mouse, true);
      onCleanup(() => {
        window.removeEventListener("pointerdown", down, true);
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", cancel, true);
        for (const t of ["mousedown", "mouseup", "click", "dblclick"] as const) window.removeEventListener(t, mouse, true);
      });
    });

    /** The lines a mode shows: what is set, and the line under the pointer. */
    const lines = createMemo(() => {
      const out: { key: string; price: number; color: string; kind: "entry" | "sl" | "tp" }[] = [];
      const at = cursor();
      const pv = preview();
      if (marketOn()) {
        if (at === null) return out;
        if (pv?.entry != null) out.push({ key: "entry", price: pv.entry, color: ENTRY_COLOR, kind: "entry" });
        out.push({ key: "sl", price: at, color: SL_COLOR, kind: "sl" });
        if (pv?.takeProfit != null) out.push({ key: "tp", price: pv.takeProfit, color: TP_COLOR, kind: "tp" });
        return out;
      }
      const p = pending();
      if (!p) return out;
      const entry = p.stage === 1 ? at : p.entry;
      const stop = p.stage === 2 ? at : p.stop;
      const tp = p.stage === 3 ? at : null;
      if (entry !== null) out.push({ key: "entry", price: entry, color: ENTRY_COLOR, kind: "entry" });
      if (stop !== null) out.push({ key: "sl", price: stop, color: SL_COLOR, kind: "sl" });
      if (tp !== null) out.push({ key: "tp", price: tp, color: TP_COLOR, kind: "tp" });
      return out;
    });
    const price = (v: number | null | undefined) => (v == null ? "—" : fmtPrice(v, tick() ?? 0.01));
    const rr = (pv: Plan) => (pv.entry != null && pv.takeProfit != null && pv.entry !== pv.stop ? Math.abs(pv.takeProfit - pv.entry) / Math.abs(pv.entry - pv.stop) : null);
    const sideText = (s: Side | null) => (s === "buy" ? "Buy" : s === "sell" ? "Sell" : null);

    const hintText = (): string | null => {
      const p = pending();
      if (p) return p.stage === 1 ? "Click the entry price" : p.stage === 2 ? "Click the stop loss" : "Click the take profit";
      if (marketOn()) return cursor() === null ? "Move the pointer over the price chart to set a stop loss" : "Click to place the order at the market";
      return null;
    };

    const orders = createMemo(() => orderList());
    const posById = createMemo(() => new Map(positions().map((p) => [p.id, p])));
    const orderById = createMemo(() => new Map(orders().map((x) => [x.id, x])));
    /** The rows by id: a row stays from one broker update to the next (a plugin updates on every quote), else its
     *  buttons would be replaced between the press and the click and never act. */
    const rowKeys = createMemo(() => [...positions().map((p) => `p:${p.id}`), ...orders().map((x) => `o:${x.id}`)], [], {
      equals: (a, b) => a.length === b.length && a.every((k, i) => k === b[i]),
    });
    const openPl = () => positions().reduce((s, p) => s + p.pl, 0);
    const presetOn = (v: number) => {
      const b = tradingUi.riskBudget();
      return b.mode === "percent" && Math.abs((parsePositive(b.value) ?? -1) - v) < 1e-6;
    };
    const stop = (e: Event) => e.stopPropagation();

    return (
      <>
        <For each={lines()}>
          {(l) => (
            <Show when={yOf(l.price)}>
              {(y) => (
                <div class="ot-tm-line" style={{ "--c": l.color, left: `${props.box.plotLeft}px`, width: `${props.box.plotRight - props.box.plotLeft}px`, top: `${y()}px` }}>
                  <span class="ot-tm-line__label">
                    <span>{l.kind === "entry" ? "Entry" : l.kind === "sl" ? "Stop loss" : "Take profit"}</span>
                    <span class="ot-value" data-no-translate>{price(l.price)}</span>
                    <Show when={l.kind === "entry" && preview()?.qty != null}>
                      <span>{sideText(preview()!.side)}</span>
                      <Show when={preview()!.type !== "market"}><span>{orderTypeText(preview()!.type)}</span></Show>
                      <span class="ot-value" data-no-translate>{fmtQty(preview()!.qty!)}</span>
                    </Show>
                    <Show when={l.kind === "tp" && preview() && rr(preview()!) != null}>
                      <span>R:R</span>
                      <span class="ot-value" data-no-translate>{rr(preview()!)!.toFixed(2)}</span>
                    </Show>
                  </span>
                </div>
              )}
            </Show>
          )}
        </For>
        <div
          ref={panelEl}
          class="ot-tm-panel"
          classList={{ "is-collapsed": settings().collapsed }}
          style={{ right: `${props.box.hostW - props.box.plotRight + 8}px`, top: `${props.box.top + 8}px` }}
          onPointerDown={stop}
          onMouseDown={stop}
          onClick={stop}
          onDblClick={stop}
          onWheel={stop}
          onContextMenu={stop}
        >
          <div class="ot-tm-head">
            <span class="ot-tm-title">Trade manager</span>
            <button
              type="button"
              class="ot-tm-icon"
              aria-label={settings().collapsed ? translate("Expand") : translate("Collapse")}
              title={settings().collapsed ? "Expand" : "Collapse"}
              onClick={() => tradeManager.update({ collapsed: !settings().collapsed })}
            >
              {settings().collapsed ? "+" : "−"}
            </button>
          </div>
          <Show when={!settings().collapsed}>
            <div class="ot-tm-values">
              <span>Open P&L</span>
              <strong class="ot-value" classList={{ "is-profit": plTone(openPl(), true) === "profit", "is-loss": plTone(openPl(), true) === "loss" }} data-no-translate>{fmtPl(openPl(), ccy())}</strong>
              <span>Risk per trade</span>
              <strong class="ot-value" data-no-translate>{budgetCash() == null ? "—" : `${fmtMoney(budgetCash())} ${ccy()}`}</strong>
            </div>
            <div class="ot-tm-risk">
              <label for={`ot-tm-risk-${paneId}`}>Risk</label>
              <input
                id={`ot-tm-risk-${paneId}`}
                type="text"
                inputmode="decimal"
                value={tradingUi.riskBudget().value}
                onInput={(e) => tradingUi.setRiskBudget({ ...tradingUi.riskBudget(), value: e.currentTarget.value })}
              />
              <select
                aria-label={translate("Risk budget")}
                value={tradingUi.riskBudget().mode}
                onChange={(e) => tradingUi.setRiskBudget({ ...tradingUi.riskBudget(), mode: e.currentTarget.value === "cash" ? "cash" : "percent" })}
              >
                <option value="percent">%</option>
                <option value="cash" data-no-translate>{ccy()}</option>
              </select>
              <label for={`ot-tm-rr-${paneId}`}>R:R</label>
              <input
                id={`ot-tm-rr-${paneId}`}
                type="text"
                inputmode="decimal"
                value={String(settings().rewardRisk)}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value.replace(",", "."));
                  if (Number.isFinite(v) && v >= 0) tradeManager.update({ rewardRisk: v });
                  else e.currentTarget.value = String(settings().rewardRisk);
                }}
              />
            </div>
            <div class="ot-tm-presets">
              <For each={settings().riskPresets}>
                {(v) => (
                  <button
                    type="button"
                    classList={{ "is-on": presetOn(v) }}
                    onClick={() => tradingUi.setRiskBudget({ mode: "percent", value: String(v) })}
                  >
                    <span class="ot-value" data-no-translate>{`${v}%`}</span>
                  </button>
                )}
              </For>
            </div>
            <div class="ot-tm-actions">
              <button type="button" class="is-market" classList={{ "is-on": marketOn() }} title="Hold Ctrl+Shift, or click here, then click the stop loss on the chart" onClick={toggleMarket}>Market</button>
              <button type="button" class="is-pending" classList={{ "is-on": pending() !== null }} title="Hold Ctrl+Alt, or click here, then click the entry, the stop loss and the take profit" onClick={togglePending}>Pending</button>
              <button type="button" class="is-close" disabled={!positions().length} onClick={closeAll}>Close all</button>
            </div>
            <label class="ot-tm-check">
              <input type="checkbox" checked={settings().fib} onChange={(e) => tradeManager.update({ fib: e.currentTarget.checked })} />
              <span>Draw a fib on each trade</span>
            </label>
            <Show when={preview()}>
              {(pv) => (
                <div class="ot-tm-preview">
                  <Show when={sideText(pv().side)}>
                    {(s) => (
                      <div class="ot-tm-preview__head" classList={{ "is-buy": pv().side === "buy", "is-sell": pv().side === "sell" }}>
                        <span>{s()}</span>
                        <Show when={pv().type !== "market"}><span>{orderTypeText(pv().type)}</span></Show>
                      </div>
                    )}
                  </Show>
                  <div class="ot-tm-values">
                    <span>Quantity</span><strong class="ot-value" data-no-translate>{pv().qty == null ? "—" : fmtQty(pv().qty!)}</strong>
                    <span>Estimated risk</span><strong class="ot-value" data-no-translate>{pv().risk == null ? "—" : `${fmtMoney(pv().risk)} ${ccy()}`}</strong>
                  </div>
                  <Show when={pv().error}>{(err) => <p class="ot-tm-error">{err()}</p>}</Show>
                </div>
              )}
            </Show>
            <Show when={notice()}>{(n) => <p class="ot-tm-error">{n()}</p>}</Show>
            <Show when={hintText()}>{(h) => <p class="ot-tm-hint">{h()}</p>}</Show>
            <div class="ot-tm-list">
              <Show when={rowKeys().length} fallback={<p class="ot-tm-empty">No positions or orders</p>}>
                <For each={rowKeys().slice(0, LIST_ROWS)}>
                  {(key) => {
                    const pos = () => (key.startsWith("p:") ? posById().get(key.slice(2)) ?? null : null);
                    const order = () => (key.startsWith("o:") ? orderById().get(key.slice(2)) ?? null : null);
                    const item = () => pos() ?? order();
                    return (
                      <Show when={item()}>
                        {(it) => (
                          <div class="ot-tm-row" classList={{ "is-buy": it().side === "buy", "is-sell": it().side === "sell" }}>
                            <span class="ot-tm-row__side">{it().side === "buy" ? "Buy" : "Sell"}</span>
                            <Show when={order()}>{(x) => <span class="ot-tm-row__type">{orderTypeText(x().type)}</span>}</Show>
                            <span class="ot-value" data-no-translate>{fmtQty(it().qty)}</span>
                            <Show
                              when={pos()}
                              fallback={<span class="ot-tm-row__value ot-value" data-no-translate>{price(order() ? orderPrice(order()!) : null)}</span>}
                            >
                              {(p) => (
                                <span class="ot-tm-row__value ot-value" classList={{ "is-profit": plTone(p().pl, true) === "profit", "is-loss": plTone(p().pl, true) === "loss" }} data-no-translate>
                                  {fmtPl(p().pl, ccy())}
                                </span>
                              )}
                            </Show>
                            <Show when={pos()}>
                              {(p) => (
                                <button type="button" class="ot-tm-row__btn" title="Move the stop loss to the entry price" disabled={!needsBreakeven(p())} onClick={() => breakeven(p())}>BE</button>
                              )}
                            </Show>
                            <button
                              type="button"
                              class="ot-tm-row__btn"
                              title={pos() ? "Close half of the position" : "Halve the order"}
                              onClick={() => {
                                const p = pos();
                                const x = order();
                                if (p) halfPosition(p);
                                else if (x) halfOrder(x);
                              }}
                            >
                              ½
                            </button>
                            <button
                              type="button"
                              class="ot-tm-row__btn is-close"
                              title={pos() ? "Close position" : "Cancel order"}
                              onClick={() => {
                                const p = pos();
                                const x = order();
                                if (p) o.askClose(p, () => broker.closePosition(null, paneId, p.id));
                                else if (x) o.askCancel(x, () => broker.cancel(x.id, paneId));
                              }}
                            >
                              ×
                            </button>
                          </div>
                        )}
                      </Show>
                    );
                  }}
                </For>
                <Show when={rowKeys().length > LIST_ROWS}>
                  <p class="ot-tm-more">{translatePlural(rowKeys().length - LIST_ROWS, { one: "+{0} more", other: "+{0} more" })}</p>
                </Show>
              </Show>
            </div>
          </Show>
        </div>
      </>
    );
  }

  return { TradeManagerLayer, active: () => marketOn() || pending() !== null };
}
