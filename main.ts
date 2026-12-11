/**
 * SPX 0DTE call agent — one long-running session per trading day. Port of
 * ../webull-spy-0dte-agent with the same entry/stop/exit rules.
 *
 * Strategy:
 *   - At 10:30am ET (one hour after the open), read SPX's level and buy
 *     SPX_CONTRACTS of the same-day-expiring SPXW CALL whose strike is nearest
 *     to (level - SPX_STRIKE_OFFSET), i.e. slightly in the money. The default
 *     offset is 10 points: SPX trades ~10x SPY, so that is SPY's $1.
 *   - Watch it every POLL_MS. Close it if its mid price falls to
 *     (1 - SPX_STOP_LOSS_PCT) x the entry price (25% loss), or at 15
 *     minutes before the close (3:45pm ET; 12:45pm on half-days), whichever
 *     comes first. At most one entry per day.
 *
 * The stop is client-side (this loop), not a resting broker STOP order:
 * option STOP orders have never been verified live against this sandbox,
 * and a resting stop would need a cancel-then-sell at EOD — the exact race
 * that stranded positions in ../webull-agent (see its CLAUDE.md).
 *
 * SPX-specific differences from the SPY agent (all live-verified 2026-10-16):
 *   - Daily 0DTE contracts are root SPXW (PM-settled). On third Fridays the
 *     AM-settled SPX monthly shares the same chain and date, so the chain is
 *     filtered by root_symbol.
 *   - The order leg's `symbol` must be "SPXW" (preview rejects "SPX").
 *   - There is no index price endpoint (stock bars reject SPX in every
 *     category), so the level is derived from put-call parity on SPXW.
 *   - Options are cash-settled: no assignment into shares at expiry.
 *   - Tick size is $0.05 below $3.00 and $0.10 at/above it, so limit prices
 *     are snapped to the tick (see snapToTick()).
 *
 * Hosting: GitHub Actions, dispatched once a day at ~10:20am ET (see
 * .github/workflows/spx-0dte.yml). The whole session must fit inside the
 * 6-hour hosted-runner cap, which is why startup refuses to run early.
 */

import "dotenv/config";
import { WebullClient } from "./webullClient";
import {
  getOptionChain,
  getOptionSnapshot,
  getPositions,
  placeOptionOrder,
  cancelOptionOrder,
  getOrderDetail,
  OptionContract,
  Position,
} from "./optionsClient";
import { isMarketHoliday, nyMinutesOf, marketCloseMinutes, todayNyDate } from "./marketHours";
import { logEvent, readState, saveTrade, setSlot, Slot } from "./tradeLogger";
import { supervisorPause } from "./supervisorControl";

const SYMBOL = "SPX";
/** Root of the daily/weekly PM-settled contracts; also the order leg symbol. */
const ROOT = "SPXW";
const CONTRACTS = parseInt(process.env.SPX_CONTRACTS ?? "1", 10);
const STRIKE_OFFSET = parseFloat(process.env.SPX_STRIKE_OFFSET ?? "10");
const STOP_LOSS_PCT = parseFloat(process.env.SPX_STOP_LOSS_PCT ?? "0.25");
/** Trailing stop (added 2026-10-21): once the option's mid has reached
 * TRAIL_ARM x entry (1.5 = up 50%), also exit if it falls TRAIL_PCT below its
 * high-water mark. With the defaults the trail's first level is 1.125x
 * entry, so once armed a stop-out is always a profit. Set TRAIL_PCT=0 to
 * disable. */
const TRAIL_ARM = parseFloat(process.env.SPX_TRAIL_ARM ?? "1.5");
const TRAIL_PCT = parseFloat(process.env.SPX_TRAIL_PCT ?? "0.20");
const POLL_MS = parseInt(process.env.SPX_POLL_MS ?? "15000", 10);
/** SPX/SPY has been ~10.06 (SPY pays dividends, SPX doesn't); only used to
 * aim the parity lookup near the money, never as the price itself. */
const SPX_PER_SPY = 10.06;

const ENTRY_MIN = 10 * 60 + 30; // 10:30am ET
const ENTRY_DEADLINE_MIN = 11 * 60; // don't enter late if the session started late
/** Second daily trade (added 2026-11-09). Sequential, not concurrent: it only
 * happens after the morning trade is CLOSED, so it's skipped if the morning
 * trade is still open past the short grace window (so at most one position
 * is ever open). Also skipped if today's realized P&L has hit the daily risk
 * limit. */
const MIDDAY_MIN = 12 * 60 + 30; // 12:30pm ET
const MIDDAY_DEADLINE_MIN = MIDDAY_MIN + 5;
/** Need at least this long between the midday entry and the EOD exit. */
const MIDDAY_MIN_HOLD_MIN = 60;
/** Midday entry is skipped once today's realized P&L is at or below minus
 * this (USD). A stop-out on a ~$2,500 contract loses ~$600-900, so $1,000
 * blocks the second trade after roughly one bad morning (matches the
 * supervisor's per-agent SPX figure). It does not cap the midday trade's own
 * loss: after a -$900 morning, a full stop could still end the day near
 * -$1,500. */
const DAILY_RISK_LIMIT = parseFloat(process.env.SPX_DAILY_RISK_LIMIT ?? "1000");
/** Midday slot switch, paused 2026-12-10 (-$2,740 over 17 trades). Set
 * SPX_MIDDAY_ENABLED=true to resume. Blocks new midday entries only. */
const MIDDAY_ENABLED = process.env.SPX_MIDDAY_ENABLED === "true";
const EXIT_BEFORE_CLOSE_MIN = 15; // 3:45pm ET on a normal day
/** On Actions, a session started before this can't reach the EOD exit
 * inside the 6-hour runner cap (10:10 -> 15:50 is 340 min + setup). */
const EARLIEST_ACTIONS_START_MIN = 10 * 60 + 10;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** SPX/SPXW options tick: $0.05 under $3.00, $0.10 from $3.00 up. Buys snap
 * up and sells snap down, so snapping only ever makes the order more
 * aggressive (never less likely to fill). Never returns below one tick. */
function snapToTick(price: number, side: "BUY" | "SELL"): number {
  const tick = price < 3 ? 0.05 : 0.1;
  const n = price / tick;
  const snapped = (side === "BUY" ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9)) * tick;
  return round2(Math.max(0.05, snapped));
}

function hhmm(min: number): string {
  return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
}

/** Escalating repricing aggressiveness for an unfilled order: starts close
 * to the live quote and roughly doubles each attempt, capped at 50%.
 *
 * FIX for the 2026-10-02 incident: the old scheme stepped by a flat $0.05
 * per attempt (and waited 30s between attempts) — on that day the real
 * fillable price turned out to be ~42% below the live bid, so it took 7
 * attempts and 3.5 minutes to cross it, during which the option kept
 * losing value anyway: the stop triggered at a 51%-loss price but didn't
 * actually fill until a 75%-loss price, ~$42 worse than it should have
 * been. A flat-cents step doesn't scale with the option's price either
 * (nickel steps mean something very different on a $0.40 option than a
 * $4 one). Percentage-based and exponential instead: aggressive enough to
 * likely cross whatever the real matching price is within 3-4 attempts,
 * without jumping straight to a throwaway price on the very first try in
 * case (as on most other days) the live quote was actually fillable as-is. */
function escalatingDiscount(attempt: number): number {
  return Math.min(0.5, 0.03 * 2 ** (attempt - 1));
}

// ---------------------------------------------------------------------------
// Market data
// ---------------------------------------------------------------------------

/** SPX index level, derived from put-call parity on today's SPXW options:
 * S = K + (call mid - put mid) at the same strike (0DTE, so rates and
 * dividends are negligible). Webull's OpenAPI has no index quote — stock
 * bars reject SPX in every category — and SPY x 10 is ~45 points off.
 * Takes the median over strikes near the money so one bad quote can't skew
 * it. Quotes are 15 min delayed like every sandbox quote, which is
 * consistent with the option prices the orders are priced from. SPY's bar is
 * used only to aim at the right strikes. */
export async function fetchSpxPrice(client: WebullClient): Promise<number | null> {
  try {
    const bars = await client.get<Array<{ close: string }>>("/openapi/market-data/stock/bars", {
      symbol: "SPY",
      category: "US_STOCK",
      timespan: "M1",
      count: "1",
    });
    const spy = bars?.[0]?.close ? parseFloat(bars[0].close) : NaN;
    if (!(spy > 0)) return null;
    const guess = spy * SPX_PER_SPY;
    const center = Math.round(guess / 5) * 5;
    const strikes = [-20, -15, -10, -5, 0, 5, 10, 15, 20].map((d) => center + d);
    const today = todayNyDate();
    const yymmdd = today.slice(2, 4) + today.slice(5, 7) + today.slice(8, 10);
    const code = (cp: "C" | "P", k: number) => `${ROOT}${yymmdd}${cp}${String(k * 1000).padStart(8, "0")}`;
    const snaps = await getOptionSnapshot(client, strikes.flatMap((k) => [code("C", k), code("P", k)]));
    const mid = (sym: string) => {
      const sn = snaps.find((x) => x.symbol === sym);
      const b = parseFloat(sn?.bid ?? "");
      const a = parseFloat(sn?.ask ?? "");
      return b > 0 && a > 0 ? (b + a) / 2 : null;
    };
    const estimates: number[] = [];
    for (const k of strikes) {
      const c = mid(code("C", k));
      const p = mid(code("P", k));
      if (c !== null && p !== null) estimates.push(k + c - p);
    }
    if (estimates.length < 3) {
      console.warn(`[price] only ${estimates.length} usable parity strikes around ${center}`);
      return null;
    }
    estimates.sort((a, b) => a - b);
    const level = round2(estimates[Math.floor(estimates.length / 2)]);
    // Sanity: parity and SPY must agree to within 1.5%, else something is off.
    if (Math.abs(level / guess - 1) > 0.015) {
      console.warn(`[price] parity level ${level} disagrees with SPY-implied ${round2(guess)}`);
      return null;
    }
    return level;
  } catch (err) {
    console.warn("[price] SPX level lookup failed:", err);
  }
  return null;
}

/** Nearest listed strike to the target; on an exact tie, the lower strike
 * (deeper in the money). */
export function pickStrikeNearest(contracts: OptionContract[], target: number): OptionContract | null {
  if (contracts.length === 0) return null;
  return [...contracts].sort((a, b) => {
    const da = Math.abs(parseFloat(a.strike_price) - target);
    const db = Math.abs(parseFloat(b.strike_price) - target);
    return da - db || parseFloat(a.strike_price) - parseFloat(b.strike_price);
  })[0];
}

interface Quote {
  bid: number;
  ask: number;
  mid: number;
  /** Last-trade price and the snapshot's own reported staleness, per
   * CLAUDE.md's "quotes are 15 minutes delayed in the sandbox" note —
   * logged at every order decision (2026-09-30 diagnostic) so a fill
   * failure can be checked against how stale the quote actually was. */
  lastPrice: number | null;
  delayMinutes: number | null;
}

async function quote(client: WebullClient, optionSymbol: string): Promise<Quote | null> {
  try {
    const snap = (await getOptionSnapshot(client, [optionSymbol]))[0];
    const bid = parseFloat(snap?.bid ?? "");
    const ask = parseFloat(snap?.ask ?? "");
    if (!(bid > 0) || !(ask > 0)) return null;
    return {
      bid,
      ask,
      mid: round2((bid + ask) / 2),
      lastPrice: snap?.price ? parseFloat(snap.price) : null,
      delayMinutes: (snap as { delay_minutes?: number })?.delay_minutes ?? null,
    };
  } catch (err) {
    console.warn(`[quote] snapshot for ${optionSymbol} failed:`, err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Broker truth
// ---------------------------------------------------------------------------

interface HeldCall {
  optionSymbol: string;
  strike: number;
  expiration: string;
  contracts: number;
  costPrice: number; // per-contract, per-share premium paid
}

/** Today's long SPXW 0DTE call, if the broker says we hold one. */
async function findHeldCallOnce(client: WebullClient, accountId: string): Promise<HeldCall | null> {
  const today = todayNyDate();
  const positions: Position[] = await getPositions(client, accountId);
  for (const p of positions) {
    const leg = p.legs?.[0];
    // Position symbol may be the index (SPX) or the root (SPXW) — not yet
    // seen live for this underlying, so accept either.
    if (p.instrument_type !== "OPTION" || (p.symbol !== SYMBOL && p.symbol !== ROOT) || !leg) continue;
    if (leg.option_type !== "CALL" || leg.option_expire_date !== today) continue;
    const qty = parseFloat(p.quantity);
    if (!(qty > 0)) continue;
    const strike = parseFloat(leg.option_exercise_price ?? "");
    return {
      optionSymbol: occ(today, strike),
      strike,
      expiration: today,
      contracts: qty,
      costPrice: parseFloat(p.cost_price ?? leg.cost ?? "0"),
    };
  }
  return null;
}

/** findHeldCallOnce() with retries. SEEN LIVE 2026-10-19 in the sibling SPY
 * live agent: a 429 from the positions endpoint, right AFTER a stop-loss
 * sell had filled, was unguarded and crashed the whole run (red Actions
 * run, no exit_filled event logged). Every caller asks the broker "what do
 * we hold?", and a transient failure must never be read as an answer, so
 * this retries with backoff and only throws if the broker stays unreachable
 * (~45s); callers that can tolerate "unknown" catch that. */
async function findHeldCall(client: WebullClient, accountId: string): Promise<HeldCall | null> {
  let lastErr: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      return await findHeldCallOnce(client, accountId);
    } catch (err) {
      lastErr = err;
      console.warn(`[positions] lookup failed (try ${i + 1}/6), retrying:`, err);
      await sleep(3000 * (i + 1));
    }
  }
  throw lastErr;
}

function occ(expiration: string, strike: number): string {
  const [y, m, d] = expiration.split("-");
  return `${ROOT}${y.slice(2)}${m}${d}C${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

const TERMINAL = new Set(["FILLED", "CANCELLED", "REJECTED", "FAILED", "EXPIRED"]);

interface Settled {
  status: string; // a TERMINAL status, or "UNKNOWN" if even the cancel never settled
  filledQuantity: number;
  filledPrice: number | null;
}

/** CONFIRMED LIVE 2026-09-28: a transient API error here (that day, a 429
 * rate-limit from settleOrder()'s poll loop calling this repeatedly during
 * exitPosition()'s stop-loss retries) used to throw uncaught all the way
 * through exitPosition() and main(), killing the whole process mid-retry.
 * The position was left open with no further attempt to close it for the
 * rest of the trading day — exitPosition()'s own giveUpAtMin deadline and
 * "still holding -> log exit_failed with an auto-exercise warning" fallback
 * never got a chance to run, because the crash happened first. Caught
 * fortunate that day (the position was gone by end of day with no
 * unusual balance change, so it evidently expired rather than being
 * exercised — but that was luck, not this code working as designed).
 * Treating a transient fetch error the same as "no order data yet" lets
 * every caller's existing retry/timeout logic keep working instead of the
 * whole process dying. */
async function orderStatus(client: WebullClient, accountId: string, clientOrderId: string) {
  let o;
  try {
    o = (await getOrderDetail(client, accountId, clientOrderId)).orders?.[0];
  } catch (err) {
    console.warn(`[order] status check for ${clientOrderId} failed transiently, treating as unknown:`, err);
    o = undefined;
  }
  return {
    status: o?.status ?? "UNKNOWN",
    filledQuantity: parseFloat(o?.filled_quantity ?? "0"),
    filledPrice: o?.filled_price ? parseFloat(o.filled_price) : null,
  };
}

/** Waits up to waitMs for the order to reach a terminal state; if it
 * hasn't, cancels it and waits for the cancel to be CONFIRMED before
 * returning. Callers never place a replacement order until this returns,
 * so two working orders can't exist for the same contract.
 *
 * Every poll is logged with elapsed time (added 2026-09-30 as a
 * diagnostic, kept permanently — cheap and it's what caught the
 * 2026-10-02 pattern below) and it keeps watching for a while after a
 * cancel too, in case a fill and a cancel are racing rather than the
 * order simply never matching. Poll cadence is 2.5s (slower than the
 * original 1.5s) specifically to avoid retriggering the 429 that crashed
 * 2026-09-28's run (fixed separately in orderStatus() below, but no
 * reason to lean on that fix more than necessary).
 *
 * waitMs default: 2026-09-30 raised this to 30s to test whether orders
 * placed at the live quote simply needed more time. 2026-10-02 settled
 * that question — they don't: every confirmed fill across 5 live trading
 * days settled in under 3 seconds, and the one multi-attempt chase that
 * day showed repricing (escalatingDiscount(), used by both callers) is
 * what actually gets an order filled, not waiting longer at the same
 * price. Callers now pass an explicit short wait (10s) and lean on more,
 * more-aggressively-priced attempts instead; this default only matters
 * for a future caller that forgets to pass one. */
async function settleOrder(client: WebullClient, accountId: string, clientOrderId: string, waitMs = 10_000): Promise<Settled> {
  const start = Date.now();
  const deadline = start + waitMs;
  let s = await orderStatus(client, accountId, clientOrderId);
  console.log(`[order] ${clientOrderId} poll @0.0s: ${s.status}`);
  while (!TERMINAL.has(s.status) && Date.now() < deadline) {
    await sleep(2500);
    s = await orderStatus(client, accountId, clientOrderId);
    console.log(`[order] ${clientOrderId} poll @${((Date.now() - start) / 1000).toFixed(1)}s: ${s.status}`);
  }
  if (TERMINAL.has(s.status)) return s;

  console.log(`[order] ${clientOrderId} still ${s.status} after ${(waitMs / 1000).toFixed(0)}s — cancelling`);
  try {
    await cancelOptionOrder(client, accountId, clientOrderId);
  } catch (err) {
    // Can legitimately fail if it filled between the last poll and now —
    // the status re-check below is what decides.
    console.warn(`[order] cancel ${clientOrderId} failed:`, err);
  }
  for (let i = 0; i < 8; i++) {
    await sleep(2500);
    s = await orderStatus(client, accountId, clientOrderId);
    console.log(`[order] ${clientOrderId} post-cancel poll @${((Date.now() - start) / 1000).toFixed(1)}s: ${s.status}`);
    if (TERMINAL.has(s.status)) return s;
  }
  return { ...s, status: "UNKNOWN" };
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

async function enter(client: WebullClient, accountId: string): Promise<HeldCall | null> {
  const today = todayNyDate();
  // Supervisor pause switch (webull-supervisor control.json): blocks NEW
  // entries only; an open position is always managed and closed as usual.
  const pause = await supervisorPause("spx-0dte");
  if (pause.paused) {
    logEvent({ event: "skipped", reason: "supervisor_paused", detail: pause.reason ?? "paused by supervisor" });
    return null;
  }
  const price = await fetchSpxPrice(client);
  if (price === null) {
    logEvent({ event: "skipped", reason: "no_price", detail: "SPX level could not be derived" });
    return null;
  }
  const target = round2(price - STRIKE_OFFSET);

  const chain = (
    await getOptionChain(client, {
      underlyingSymbol: SYMBOL,
      optionType: "CALL",
      startDate: today,
      endDate: today,
      strikePriceGte: Math.floor(target - 30),
      strikePriceLte: Math.ceil(price + 30),
    })
  ).filter((c) => c.expiration_date === today && c.root_symbol === ROOT);
  const contract = pickStrikeNearest(chain, target);
  if (!contract) {
    logEvent({ event: "skipped", reason: "no_0dte_contract", detail: `no SPXW CALL expiring ${today} near strike ${target}` });
    return null;
  }
  const strike = parseFloat(contract.strike_price);
  console.log(`[decision] SPX ${price} - ${STRIKE_OFFSET} = target ${target} -> ${contract.symbol} (strike ${strike})`);

  // Buy at an escalating premium over the ask if earlier attempts don't
  // fill — see escalatingDiscount()'s comment for why (2026-10-02 fix).
  // Each attempt gets 10s to fill (down from 60s on 2026-09-30: every
  // confirmed fill across 5 live trading days settled in under 3s, so a
  // long wait was only ever wasted time, never a real chance at a fill —
  // the 2026-10-02 incident showed waiting longer doesn't help, repricing
  // does). 5 attempts x (10s + ~20s cancel-confirm) is ~2.5 minutes
  // worst case, trivial against the ~30 minute entry budget.
  for (let attempt = 1; attempt <= 5; attempt++) {
    const q = await quote(client, contract.symbol);
    if (!q) {
      logEvent({ event: "skipped", reason: "no_quote", detail: `no usable bid/ask for ${contract.symbol}` });
      return null;
    }
    const limitPrice = snapToTick(q.ask * (1 + escalatingDiscount(attempt)), "BUY");
    console.log(`[quote] ${contract.symbol} bid ${q.bid} ask ${q.ask} last ${q.lastPrice} delay_minutes ${q.delayMinutes}`);
    const res = await placeOptionOrder(client, accountId, {
      underlyingSymbol: ROOT,
      optionSymbol: contract.symbol,
      side: "BUY",
      quantity: CONTRACTS,
      optionType: "CALL",
      strikePrice: strike,
      expirationDate: today,
      limitPrice,
      positionIntent: "BUY_TO_OPEN",
    });
    const clientOrderId = (res.client_order_id as string) ?? "";
    const s = await settleOrder(client, accountId, clientOrderId, 10_000);
    console.log(`[order] BUY_TO_OPEN attempt ${attempt} @ ${limitPrice} (ask ${q.ask} +${(escalatingDiscount(attempt) * 100).toFixed(0)}%): ${s.status}, filled ${s.filledQuantity}`);
    const qAfter = await quote(client, contract.symbol);
    if (qAfter) console.log(`[quote] ${contract.symbol} AFTER settle: bid ${qAfter.bid} ask ${qAfter.ask} last ${qAfter.lastPrice} (was ask ${q.ask} at order time)`);

    // Broker positions decide what we actually hold (partial fills, or an
    // UNKNOWN settle, both land here correctly).
    const held = await findHeldCall(client, accountId);
    if (held) {
      const entryPrice = held.costPrice || s.filledPrice || q.ask;
      held.costPrice = entryPrice;
      logEvent({
        event: "entry_filled",
        optionSymbol: held.optionSymbol,
        strike: held.strike,
        expiration: today,
        contracts: held.contracts,
        entryPrice,
        totalCost: round2(entryPrice * held.contracts * 100),
        underlyingPrice: price,
        targetStrike: target,
        clientOrderId,
      });
      return held;
    }
    if (s.status === "UNKNOWN") break; // don't stack a second order on an unsettled one
  }
  logEvent({ event: "skipped", reason: "order_not_filled", detail: `BUY_TO_OPEN ${contract.symbol} never filled` });
  return null;
}

// ---------------------------------------------------------------------------
// Exit
// ---------------------------------------------------------------------------

/** Sells the held call with LIMIT orders, repricing down from the bid by
 * escalatingDiscount() each unfilled attempt, until flat or `giveUpAtMin`
 * (NY minutes). Returns true once the broker shows no position. */
async function exitPosition(
  client: WebullClient,
  accountId: string,
  held: HeldCall,
  reason: "stop_loss" | "trailing_stop" | "eod",
  giveUpAtMin: number
): Promise<boolean> {
  let proceeds = 0;
  let sold = 0;
  for (let attempt = 1; nyMinutesOf(new Date()) < giveUpAtMin; attempt++) {
    // CONFIRMED LIVE 2026-09-28: an uncaught transient error anywhere in
    // this loop body (that day: a 429 from settleOrder's poll) used to kill
    // the whole process mid-retry, skipping past giveUpAtMin entirely and
    // leaving the position open with zero further attempts to close it —
    // the exit_failed/auto-exercise-warning fallback below never got a
    // chance to run. Wrapping the whole body means any transient error just
    // costs one retry (bounded by the loop's own giveUpAtMin deadline
    // either way), never gets misread as "no position, done" (that
    // conclusion only ever comes from a successful findHeldCall call
    // actually returning null, never from a failure), and — if genuinely
    // still unable to close by the deadline — always reaches the graceful
    // "still holding, log exit_failed, warn about exercise risk" path
    // below instead of crashing past it.
    try {
      const current = await findHeldCall(client, accountId);
      if (!current) break;
      const q = await quote(client, current.optionSymbol);
      if (!q) {
        console.warn(`[exit] no quote for ${current.optionSymbol}, retrying`);
        await sleep(5000);
        continue;
      }
      // FIX for the 2026-10-02 incident: a flat $0.05 step with a 30s wait
      // took 7 attempts / 3.5 minutes to cross the real fillable price,
      // which was ~42% below the live bid — the option lost most of its
      // remaining value during that chase, turning an on-target ~51%-loss
      // stop into an actual 75%-loss exit. Percentage-based escalation
      // (see escalatingDiscount()) plus a short 10s settle wait (down from
      // 30s — every confirmed fill across 5 trading days settled in under
      // 3s, so the extra wait was never buying a real chance at a fill)
      // means far more attempts fit in the same giveUpAtMin budget, each
      // one meaningfully more aggressive than the last.
      const limit = snapToTick(q.bid * (1 - escalatingDiscount(attempt)), "SELL");
      console.log(`[quote] ${current.optionSymbol} bid ${q.bid} ask ${q.ask} last ${q.lastPrice} delay_minutes ${q.delayMinutes}`);
      const res = await placeOptionOrder(client, accountId, {
        underlyingSymbol: ROOT,
        optionSymbol: current.optionSymbol,
        side: "SELL",
        quantity: current.contracts,
        optionType: "CALL",
        strikePrice: current.strike,
        expirationDate: current.expiration,
        limitPrice: limit,
        positionIntent: "SELL_TO_CLOSE",
      });
      const s = await settleOrder(client, accountId, (res.client_order_id as string) ?? "", 10_000);
      console.log(`[exit] SELL_TO_CLOSE attempt ${attempt} @ ${limit} (bid ${q.bid} -${(escalatingDiscount(attempt) * 100).toFixed(0)}%) (${reason}): ${s.status}, filled ${s.filledQuantity}`);
      const qAfter = await quote(client, current.optionSymbol);
      if (qAfter) console.log(`[quote] ${current.optionSymbol} AFTER settle: bid ${qAfter.bid} ask ${qAfter.ask} last ${qAfter.lastPrice} (was bid ${q.bid} at order time)`);
      if (s.filledQuantity > 0) {
        proceeds += (s.filledPrice ?? limit) * s.filledQuantity;
        sold += s.filledQuantity;
      }
      if (s.status === "UNKNOWN") await sleep(10_000); // let it settle before re-checking positions
    } catch (err) {
      console.warn(`[exit] attempt ${attempt} hit a transient error, will retry:`, err);
      await sleep(5000);
    }
  }

  let stillHeld: boolean;
  try {
    stillHeld = (await findHeldCall(client, accountId)) !== null;
  } catch (err) {
    // Positions unreachable even after retries: we can't claim the exit
    // succeeded, and we must not crash before logging. Fail loudly instead.
    console.error("[exit] could not confirm final position:", err);
    stillHeld = true;
  }
  if (stillHeld) {
    logEvent({
      event: "exit_failed",
      optionSymbol: held.optionSymbol,
      reason,
      detail: `still holding (or position status unconfirmed) after retrying until ${hhmm(giveUpAtMin)} ET — CHECK AND CLOSE MANUALLY; SPXW is cash-settled so there is no share assignment, but the position rides to expiry unmanaged and settles at intrinsic value (or zero)`,
    });
    return false;
  }

  const exitPrice = sold > 0 ? round2(proceeds / sold) : 0;
  const realizedPnl = round2((exitPrice - held.costPrice) * held.contracts * 100);
  logEvent({
    event: "exit_filled",
    optionSymbol: held.optionSymbol,
    reason,
    contracts: held.contracts,
    entryPrice: held.costPrice,
    exitPrice,
    realizedPnl,
    pctReturn: round2(((exitPrice - held.costPrice) / held.costPrice) * 100),
  });
  saveTrade(todayNyDate(), { exitPrice, exitReason: reason, realizedPnl });
  return true;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

async function monitor(client: WebullClient, accountId: string, held: HeldCall): Promise<boolean> {
  const closeMin = marketCloseMinutes();
  const exitMin = closeMin - EXIT_BEFORE_CLOSE_MIN;
  const stopPrice = round2(held.costPrice * (1 - STOP_LOSS_PCT));
  console.log(`[monitor] ${held.optionSymbol} x${held.contracts} entry ${held.costPrice}, stop at mid <= ${stopPrice}, EOD exit ${hhmm(exitMin)} ET`);

  let lastLog = 0;
  let lastReconcile = Date.now();
  // High-water mark of the mid. A restart (resume after a crash) restarts it
  // from the current price, so the trail can only be looser, never wrong.
  let peak = held.costPrice;
  for (;;) {
    if (nyMinutesOf(new Date()) >= exitMin) {
      return exitPosition(client, accountId, held, "eod", closeMin - 1);
    }
    const q = await quote(client, held.optionSymbol);
    if (q && q.mid <= stopPrice) {
      console.log(`[monitor] STOP: mid ${q.mid} <= ${stopPrice}`);
      return exitPosition(client, accountId, held, "stop_loss", closeMin - 1);
    }
    // Ignore wide-spread quotes for the peak so one bad print can't arm or
    // ratchet the trail.
    if (q && (q.ask - q.bid) / q.mid <= 0.1) peak = Math.max(peak, q.mid);
    if (TRAIL_PCT > 0 && peak >= held.costPrice * TRAIL_ARM && q) {
      const trailStop = round2(peak * (1 - TRAIL_PCT));
      if (q.mid <= trailStop) {
        console.log(`[monitor] TRAILING STOP: mid ${q.mid} <= ${trailStop} (peak ${peak}, entry ${held.costPrice})`);
        return exitPosition(client, accountId, held, "trailing_stop", closeMin - 1);
      }
    }
    if (Date.now() - lastLog >= 60_000) {
      const pnl = q ? round2((q.mid - held.costPrice) * held.contracts * 100) : null;
      console.log(`[monitor] bid ${q?.bid ?? "-"} ask ${q?.ask ?? "-"} mid ${q?.mid ?? "-"} | unrealized ${pnl ?? "?"} | peak ${peak}`);
      lastLog = Date.now();
    }
    // Every 5 minutes, confirm with the broker that we still hold it (it
    // could be closed by hand in the app).
    if (Date.now() - lastReconcile >= 300_000) {
      lastReconcile = Date.now();
      try {
        if (!(await findHeldCall(client, accountId))) {
          logEvent({ event: "position_gone", optionSymbol: held.optionSymbol, detail: "broker no longer shows the position (closed outside this agent?)" });
          return true;
        }
      } catch (err) {
        console.warn("[monitor] reconcile skipped, positions unreachable:", err); // keep watching the stop
      }
    }
    await sleep(POLL_MS);
  }
}

export async function runSession(client: WebullClient, accountId: string): Promise<boolean> {
  const now = new Date();
  const today = todayNyDate(now);
  if (isMarketHoliday(now)) {
    console.log(`[session] ${today} is a weekend/holiday — nothing to do`);
    return true;
  }
  if (process.env.GITHUB_ACTIONS === "true" && nyMinutesOf(now) < EARLIEST_ACTIONS_START_MIN) {
    throw new Error(
      `Started at ${hhmm(nyMinutesOf(now))} ET, before ${hhmm(EARLIEST_ACTIONS_START_MIN)} — the session wouldn't reach the EOD exit inside the 6h runner cap. Fix the dispatch time.`
    );
  }

  // Resume first: a position we already hold (e.g. after a crashed/re-run
  // job) is always managed, whatever the clock or state file say. Which slot
  // it belongs to is decided by the state file (midday only if its symbol
  // matches the midday record); a morning resume goes on to the midday
  // trade once it closes.
  const existing = await findHeldCall(client, accountId);
  if (existing) {
    const state = readState();
    const today0 = state?.date === today ? state : null;
    const slot: Slot = today0?.midday?.optionSymbol === existing.optionSymbol ? "midday" : "morning";
    setSlot(slot);
    const rec = slot === "midday" ? today0?.midday : today0;
    if (rec?.entryPrice) existing.costPrice = rec.entryPrice;
    logEvent({ event: "resumed", optionSymbol: existing.optionSymbol, contracts: existing.contracts, entryPrice: existing.costPrice, detail: "found an open 0DTE call at startup" });
    saveTrade(today, { entered: true, optionSymbol: existing.optionSymbol, strike: existing.strike, contracts: existing.contracts, entryPrice: existing.costPrice });
    const ok = await monitor(client, accountId, existing);
    return ok && slot === "morning" ? runMidday(client, accountId, today) : ok;
  }

  const state = readState();
  if (state?.date === today && state.entered) {
    // Morning already traded and (no position held) closed.
    if (state.midday?.entered) {
      logEvent({ event: "skipped", reason: "already_entered_today", detail: `already traded ${state.optionSymbol} and ${state.midday.optionSymbol} today` });
      return true;
    }
    return runMidday(client, accountId, today);
  }

  setSlot("morning");
  for (;;) {
    const min = nyMinutesOf(new Date());
    if (min >= ENTRY_MIN) break;
    console.log(`[session] waiting for ${hhmm(ENTRY_MIN)} ET entry (now ${hhmm(min)})`);
    await sleep(Math.min(60_000, (ENTRY_MIN - min) * 60_000));
  }
  if (nyMinutesOf(new Date()) >= ENTRY_DEADLINE_MIN) {
    logEvent({ event: "skipped", reason: "past_entry_window", detail: `session reached entry at ${hhmm(nyMinutesOf(new Date()))} ET, after the ${hhmm(ENTRY_DEADLINE_MIN)} cutoff` });
  } else {
    const held = await enter(client, accountId);
    if (held) {
      saveTrade(today, { entered: true, optionSymbol: held.optionSymbol, strike: held.strike, contracts: held.contracts, entryPrice: held.costPrice });
      if (!(await monitor(client, accountId, held))) return false;
    }
  }
  return runMidday(client, accountId, today);
}

/** The 12:30pm ET trade. Called only once the morning trade is closed (or
 * never happened). Waits for 12:30, then checks, in order: it isn't too late
 * (the morning trade may have closed after the window), there's still time
 * to hold before the EOD exit, and the daily risk limit isn't hit. */
async function runMidday(client: WebullClient, accountId: string, today: string): Promise<boolean> {
  setSlot("midday");
  if (!MIDDAY_ENABLED) {
    logEvent({ event: "skipped", reason: "midday_disabled", detail: "midday slot is paused (SPX_MIDDAY_ENABLED is not true)" });
    return true;
  }
  const exitMin = marketCloseMinutes() - EXIT_BEFORE_CLOSE_MIN;
  if (exitMin - MIDDAY_MIN < MIDDAY_MIN_HOLD_MIN) {
    logEvent({ event: "skipped", reason: "early_close", detail: `EOD exit at ${hhmm(exitMin)} ET leaves under ${MIDDAY_MIN_HOLD_MIN} min after the ${hhmm(MIDDAY_MIN)} entry` });
    return true;
  }
  for (;;) {
    const min = nyMinutesOf(new Date());
    if (min >= MIDDAY_MIN) break;
    console.log(`[session] waiting for ${hhmm(MIDDAY_MIN)} ET midday entry (now ${hhmm(min)})`);
    await sleep(Math.min(60_000, (MIDDAY_MIN - min) * 60_000));
  }
  const now = nyMinutesOf(new Date());
  if (now >= MIDDAY_DEADLINE_MIN) {
    logEvent({ event: "skipped", reason: "past_entry_window", detail: `morning trade was still open at ${hhmm(MIDDAY_MIN)} (or the session is late): at ${hhmm(now)} ET, past the ${hhmm(MIDDAY_DEADLINE_MIN)} cutoff` });
    return true;
  }

  // Daily risk limit: realized P&L so far today (the morning trade; 0 if it
  // never traded). Read from the state file, which exitPosition() updates.
  const state = readState();
  const realizedToday = state?.date === today ? state.realizedPnl ?? 0 : 0;
  if (realizedToday <= -DAILY_RISK_LIMIT) {
    logEvent({ event: "skipped", reason: "daily_risk_limit", detail: `today's realized P&L is $${round2(realizedToday)} (<= -$${DAILY_RISK_LIMIT} limit) — skipping the midday entry` });
    return true;
  }
  console.log(`[midday] realized today $${round2(realizedToday)}, limit -$${DAILY_RISK_LIMIT} — entering`);

  const held = await enter(client, accountId);
  if (!held) return true;
  saveTrade(today, { entered: true, optionSymbol: held.optionSymbol, strike: held.strike, contracts: held.contracts, entryPrice: held.costPrice });
  return monitor(client, accountId, held);
}

async function main() {
  const baseUrl = process.env.WEBULL_BASE_URL ?? "https://api.sandbox.webull.com";
  const accountId = process.env.WEBULL_SANDBOX_ACCOUNT_ID;
  if (!accountId) throw new Error("WEBULL_SANDBOX_ACCOUNT_ID must be set — refusing to guess an account.");
  const client = new WebullClient({
    appKey: process.env.WEBULL_APP_KEY!,
    appSecret: process.env.WEBULL_APP_SECRET!,
    baseUrl,
    host: new URL(baseUrl).host,
  });
  const ok = await runSession(client, accountId);
  if (!ok) process.exit(1); // red run in the Actions UI = position may still be open
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[fatal]", err);
    process.exit(1);
  });
}
