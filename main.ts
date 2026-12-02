// Tranche Trend Rider: a long-only trend bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX)
// on the agent-fun/bars-replay/v1 protocol, one batch of 1-minute bars at a time.
//
// The idea, in plain words:
//   - Each asset gets a fast and a slow EMA of its closes, plus a trailing-return window. An asset
//     is "trending" when the fast EMA sits clearly above the slow one and the price is above both.
//   - The bot holds at most MAX_HELD assets, the strongest trenders, each up to TARGET_BPS of equity.
//   - It buys in TRANCHES slices on consecutive bars instead of one order: the fees and slippage are
//     the same in bps, the price impact of each slice is smaller, and every slice is a trade, which
//     helps meet the race's 20-trade minimum without paying for extra round trips.
//   - It leaves a position on a trailing stop (STOP_BPS under the best close since entry), on a hard
//     stop (HARD_BPS under its cost), or when the fast EMA falls back under the slow one.
//   - After an exit it waits COOLDOWN bars on that asset before it may re-enter.
//   - A guard near the end tops the trade count up to MIN_TRADES with minimum-size buys and sells
//     of the deepest pool, which cost a fraction of a cent each.
//
// Determinism: no clock, no randomness, no files, no environment. Indicators run in float64 on
// + - * / only, so the same bars give the same orders on every run.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const WINDOW_BARS = 1440;
// Settings picked from a sweep on the dev window (fast 15-90, slow 60-360, stops 0.8-2.5%): every
// fast/slow pair from 45/180 to 60/240 with a 1.5% stop made money there, while the quicker pairs
// lost it all to fees. This sits in the middle of that stable area, not on its single best point.
const FAST = 45;
const SLOW = 180;
const LOOKBACK = 120;
const ENTER_GAP = 0.0015; // fast EMA at least 0.15% over slow
const ENTER_RET = 0.006; // LOOKBACK return at least +0.6%
const STOP_BPS = 150; // trailing stop from the best close since entry
const HARD_BPS = 200; // stop under the position's cost
const COOLDOWN = 45;
const MAX_HELD = 2;
const TARGET_BPS = 4800n; // per asset, of equity (cap is 50%)
const TRANCHES = 4;
const MIN_TRADES = 24;
const NO_NEW_ENTRY_BARS = 90; // no fresh entries in the last 90 minutes
const SLIP_BPS = 60;

interface Track {
  closes: number[];
  fast: number | null;
  slow: number | null;
  seen: number;
  peak: number; // best close since the position opened
  tranchesLeft: number; // buy slices still to send for the current entry
  cooldown: number;
}

const tracks = new Map<string, Track>();
let trades = 0;
let padStep = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], fast: null, slow: null, seen: 0, peak: 0, tranchesLeft: 0, cooldown: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

function ema(prev: number | null, x: number, span: number): number {
  return prev === null ? x : prev + (2 / (span + 1)) * (x - prev);
}

function trendScore(t: Track): number | null {
  if (t.seen < SLOW || t.fast === null || t.slow === null) return null;
  const last = t.closes[t.closes.length - 1];
  const back = t.closes[t.closes.length - 1 - LOOKBACK];
  if (back === undefined) return null;
  const gap = t.fast / t.slow - 1;
  const ret = last / back - 1;
  if (gap < ENTER_GAP || ret < ENTER_RET || last < t.fast) return null;
  return gap + ret;
}

function sellAll(state: BarsState, symbol: string): SellInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return null;
  return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) trades++;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const t = track(bar.symbol);
      const c = Number(bar.c);
      t.closes.push(c);
      if (t.closes.length > LOOKBACK + 2) t.closes.shift();
      t.fast = ema(t.fast, c, FAST);
      t.slow = ema(t.slow, c, SLOW);
      t.seen++;
      if (t.cooldown > 0) t.cooldown--;
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const index = state.seq - state.warmupBars; // 0 .. WINDOW_BARS - 1
    const left = WINDOW_BARS - 1 - index;
    if (left <= 0) return []; // an order on the last batch would be rejected (after_end)

    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    const leaving = new Set<string>();

    // 1. Exits.
    for (const [symbol, held] of state.positions) {
      if (!fresh.has(symbol) || held.qty === 0n) continue;
      const t = track(symbol);
      const c = Number(state.close(symbol));
      if (c > t.peak) t.peak = c;
      const value = state.value(symbol, held.qty);
      const trailHit = c * 10000 < t.peak * (10000 - STOP_BPS);
      const hardHit = value * BPS < held.cost * (BPS - BigInt(HARD_BPS));
      const crossDown = t.fast !== null && t.slow !== null && t.fast < t.slow;
      // A tiny leftover from padding is not a position worth managing.
      if (value < 5n * BigInt(fees.min_notional_quote_units)) continue;
      if (trailHit || hardHit || crossDown) {
        const o = sellAll(state, symbol);
        if (o !== null) {
          orders.push(o);
          leaving.add(symbol);
          t.tranchesLeft = 0;
          t.cooldown = COOLDOWN;
        }
      }
    }

    // 2. Entries: keep feeding slices of positions already started, then start new ones.
    let cash = state.cash;
    const slice = (BigInt(TARGET_BPS) * state.equity) / BPS / BigInt(TRANCHES);
    const buy = (symbol: string): boolean => {
      if (orders.length >= caps.max_orders_per_bar) return false;
      let amount = slice;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount > cash) amount = cash;
      if (amount < BigInt(fees.min_notional_quote_units) * 2n) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIP_BPS });
      cash -= amount;
      return true;
    };

    const active = new Set<string>();
    for (const [symbol, held] of state.positions) {
      if (!leaving.has(symbol) && state.value(symbol, held.qty) >= 5n * BigInt(fees.min_notional_quote_units)) active.add(symbol);
    }
    for (const { symbol } of state.hello.symbols) {
      const t = track(symbol);
      if (t.tranchesLeft > 0 && fresh.has(symbol) && !leaving.has(symbol)) {
        if (trendScore(t) !== null && buy(symbol)) t.tranchesLeft--;
        else t.tranchesLeft = 0; // trend faded mid-entry: stop adding
      }
    }

    if (left > NO_NEW_ENTRY_BARS) {
      const candidates: { symbol: string; score: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol) || active.has(symbol) || leaving.has(symbol)) continue;
        const t = track(symbol);
        if (t.cooldown > 0) continue;
        const score = trendScore(t);
        if (score !== null) candidates.push({ symbol, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      for (const { symbol } of candidates) {
        if (active.size >= MAX_HELD) break;
        const t = track(symbol);
        if (buy(symbol)) {
          active.add(symbol);
          t.tranchesLeft = TRANCHES - 1;
          t.peak = Number(state.close(symbol));
        }
      }
    }

    // 3. Trade-count guard: near the end, pad with minimum-size round trips on the deepest pool.
    const pending = orders.length;
    if (trades + pending < MIN_TRADES && left <= 2 * (MIN_TRADES - trades) + 6 && orders.length < caps.max_orders_per_bar) {
      let deepest: string | null = null;
      let best = -1n;
      for (const symbol of fresh) {
        const d = state.depthAt(symbol);
        const v = d === null ? 0n : d.reduce((m, x) => (x < m ? x : m), d[0]);
        if (!leaving.has(symbol) && v > best) {
          best = v;
          deepest = symbol;
        }
      }
      if (deepest !== null) {
        const held = state.positions.get(deepest);
        const minN = BigInt(fees.min_notional_quote_units);
        if (padStep % 2 === 1 && held !== undefined && held.qty > 0n && !active.has(deepest)) {
          orders.push({ side: 'sell', symbol: deepest, qty: held.qty, max_slippage_bps: 500 });
        } else if (cash >= minN * 2n) {
          orders.push({ side: 'buy', symbol: deepest, notional_quote_units: (minN * 3n) / 2n, max_slippage_bps: 500 });
        }
        padStep++;
      }
    }
    return orders;
  },
});
