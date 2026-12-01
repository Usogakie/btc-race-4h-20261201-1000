// BTC scalp bot, variant E: regime-switching ensemble for the 4h race on
// 1-minute CBBTC bars (agent-fun/bars-replay/v1).
//
// Regime detector: a Kaufman-style efficiency ratio over 30 bars — net
// displacement divided by total path length — EMA-smoothed (alpha 0.15).
// High ER means the market is trending, low ER means it is ranging. The
// regime flips only past hysteresis bounds (trend above 0.6, range below
// 0.4), so it never flip-flops bar to bar.
//
// Modes (the regime picks the entry mix, never the exit of a live position):
// - Trend: fast momentum. Buys a 5-bar (or fast 3-bar) up-move in $100
//   tranches, pyramids while the move persists, and peels one tranche when
//   the 5-bar return turns down. A strong entry (20-bar return > 40 bps
//   with a rising 5-bar return) opens with $300 at once, so a real trend
//   is caught near its start instead of dribbled into. A -15 bps position
//   stop-loss sells everything.
// - Range: mean reversion, small and rare. Buys a dip (30-bar drawdown
//   below -40 bps that has stopped falling, while the 60-bar trend is not
//   down) in a single $100 tranche, exits on a price-based +30/-30 bps
//   move from its entry close, and is rate-limited to one dip trade per
//   60 bars. Price-based exits (not cost-based) keep fee changes from
//   moving the trigger and churning the position.
//
// A position is always managed by the rules of the mode that opened it,
// even if the regime flips mid-hold, so a pullback that merely looks
// range-like cannot stop out a good trend position.
//
// Trade-pace keeper: the race needs at least 20 trades per 240 bars, so
// when the bot falls behind pace it manufactures cheap $100 round trips:
// a pace buy on a 3-bar uptick, closed 2 bars later (or on a +/-15-20 bps
// move). The keeper fires on the total filled count, and also when the
// trailing 60 bars saw fewer than 4 trades, so a long silent hold cannot
// starve the count. Pace trades are capped at 8 per rolling 240 bars.
// When fully invested and behind pace, a pace cycle sells one $100 tranche
// and buys it back 2 bars later. Pace positions are exempt from the main
// stop/peel while open, so their exits never cascade. Main vs pace trades
// are told apart by client_id ('m…' vs 'p…'), read back from fills, so
// the keeper can never close the trend gate for main entries.
//
// Deterministic: no clock, no randomness, no environment; the only inputs
// are the bars and fills the harness sends.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const TRANCHE = 100_000_000n; // $100, in micro-USDC
const SELL_TARGET = 101_000_000n; // $101 at the close, so a sold tranche clears $100
const FIRST_STRONG = 300_000_000n; // $300 first buy on a strong-entry signal
const MAX_TRANCHES = 10;
const ENTER_BPS = 25; // 5-bar return that opens / adds
const FAST_ENTER_BPS = 10; // 3-bar return that also opens / adds
const STRONG_R20_BPS = 40; // 20-bar return for a strong entry
const STRONG_R5_BPS = 15; // 5-bar return for a strong entry
const EXIT_BPS = 50; // 5-bar return that starts peeling tranches off
const STOP_BPS = 15; // position PnL that sells everything
const TREND_BARS = 60; // trend gate lookback
const ADD_GAP = 2; // bars between pyramid adds
const PACE_BARS = 12; // one trade per 12 bars keeps the 20-in-240 pace
const PACE_DEFICIT = 2; // trades behind pace before the keeper fires
const PACE_GAP = 10; // bars between pace trades
const PACE_MAX = 8; // pace round trips per rolling 240 scored bars
const PACE_HOLD = 2; // bars a pace tranche is held before its timed exit
const PACE_STOP_BPS = 15; // pace tranche exit: move against entry
const PACE_TP_BPS = 20; // pace tranche exit: move for entry
const TRAIL_BARS = 60; // trailing window for the silent-hold pace trigger
const TRAIL_MIN_TRADES = 4; // trades in the trailing window to stay quiet
const MAX_SLIP = 200; // bps of slippage allowed vs the latest close

// Regime detector.
const ER_BARS = 30; // efficiency-ratio lookback
const ER_ALPHA = 0.15; // EMA smoothing of the efficiency ratio
const ER_LO = 0.2; // ER mapped to regime weight 0
const ER_HI = 0.5; // ER mapped to regime weight 1
const W_ENTER_TREND = 0.6; // regime weight to switch range -> trend
const W_EXIT_TREND = 0.4; // regime weight to switch trend -> range

// Range (mean-reversion) mode.
const DIP_DD_BPS = 40; // 30-bar drawdown that marks a dip
const DIP_R5_BPS = 0; // dip must have stopped falling (5-bar return above this)
const DIP_R60_BPS = 0; // dip only when the 60-bar trend is not down
const MR_GAP = 60; // bars between mean-reversion dip trades
const MR_TP_BPS = 30; // range exit: price move for entry close
const MR_STOP_BPS = 30; // range exit: price move against entry close

const closes: number[] = [];
let mainFilled = 0; // filled orders with a main ('m…') client_id
let nextMainId = 1;
let nextPaceId = 1;
let lastBuy = -1000000;
let lastSell = -1000000;
let lastPaceBuy = -1000000;
let lastMr = -1000000;
let erSmooth: number | null = null;
let mode: 'trend' | 'range' = 'trend';
let posMode: 'trend' | 'range' | null = null; // mode that opened the live position
let rangeEntry = 0; // close the range position was opened at (0 = none)
let paceOpenBar = -1; // scored bar the live pace tranche filled on (-1 = none)
let pacePrice = 0; // close the live pace tranche was decided at
let pendingPaceId: string | null = null; // pace buy awaiting its fill
let pendingCycleSellId: string | null = null; // pace cycle sell awaiting its fill
let cycleRebuy = -1; // scored bar to buy the cycled tranche back (-1 = none)
let cycleDelays = 0;
const paceBars: number[] = []; // scored bars of pace buys (rolling 240)
const tradeBars: number[] = []; // scored bars where any fill arrived

/** Trailing k-bar close return in bps, or null without enough bars. */
function ret(k: number): number | null {
  const n = closes.length;
  if (n <= k) return null;
  return (closes[n - 1] / closes[n - 1 - k] - 1) * 10000;
}

/** Quantity of SYM worth `value` micro-USDC at the latest close, rounded up. */
function qtyFor(state: BarsState, value: bigint): bigint {
  const s = state.symbols.get(SYM)!;
  const num = value * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = state.close(SYM)! * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den + 1n;
}

/** True when the bot is behind the trade pace, on average or recently. */
function behindPace(scored: number, filled: number): boolean {
  if (scored / PACE_BARS - filled >= PACE_DEFICIT) return true;
  if (scored >= TRAIL_BARS) {
    let recent = 0;
    for (const b of tradeBars) if (scored - b < TRAIL_BARS) recent++;
    if (recent < TRAIL_MIN_TRADES) return true;
  }
  return false;
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    // A fill delivered in this batch filled at this batch's bar: the
    // batch's own scored index is its fill bar (fill_bar is a bar time,
    // not a sequence number, so it must not be used as one).
    const scored = state.seq - state.warmupBars;
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const scoredFill = scored;
      tradeBars.push(scoredFill);
      if (f.client_id.startsWith('m')) mainFilled++;
      if (pendingPaceId !== null && f.client_id === pendingPaceId) {
        pendingPaceId = null;
        paceOpenBar = scoredFill;
      }
      if (pendingCycleSellId !== null && f.client_id === pendingCycleSellId) {
        pendingCycleSellId = null;
        cycleRebuy = scoredFill + PACE_HOLD;
        cycleDelays = 0;
      }
    }
    // A pace buy that never filled (rejected) leaves no live pace tranche.
    if (pendingPaceId !== null && batch.fills.some((f) => f.client_id === pendingPaceId)) {
      pendingPaceId = null;
    }
    if (pendingCycleSellId !== null && batch.fills.some((f) => f.client_id === pendingCycleSellId)) {
      pendingCycleSellId = null;
      cycleRebuy = -1;
    }
    const bar = batch.bars.find((b) => b.symbol === SYM);
    if (bar !== undefined) closes.push(Number(bar.c));
    if (state.warmingUp) return [];
    const r5 = ret(5);
    const r3 = ret(3);
    if (r5 === null) return [];

    // Regime detector: smoothed Kaufman efficiency ratio, with hysteresis.
    if (closes.length > ER_BARS) {
      const n = closes.length;
      const disp = Math.abs(closes[n - 1] - closes[n - 1 - ER_BARS]);
      let vol = 0;
      for (let j = n - ER_BARS; j < n; j++) vol += Math.abs(closes[j] - closes[j - 1]);
      const er = vol > 0 ? disp / vol : 0;
      erSmooth = erSmooth === null ? er : (1 - ER_ALPHA) * erSmooth + ER_ALPHA * er;
    }
    const ers = erSmooth === null ? 0.25 : erSmooth;
    const w = Math.min(1, Math.max(0, (ers - ER_LO) / (ER_HI - ER_LO)));
    if (mode === 'trend') {
      if (w < W_EXIT_TREND) mode = 'range';
    } else if (w > W_ENTER_TREND) {
      mode = 'trend';
    }

    const r20 = ret(20);
    const r60 = ret(TREND_BARS);
    const filled = tradeBars.length;
    const behind = behindPace(scored, filled);
    const behindMain = scored / PACE_BARS - mainFilled > 0;
    while (paceBars.length > 0 && scored - paceBars[0] >= 240) paceBars.shift();
    const paceOk = paceBars.length < PACE_MAX;
    const qty = state.positions.get(SYM)?.qty ?? 0n;
    const cash = state.cash;
    const price = closes[closes.length - 1];

    const paceBuy = (): OrderInput[] => {
      const id = `p${nextPaceId++}`;
      pendingPaceId = id;
      lastBuy = state.seq;
      lastPaceBuy = state.seq;
      pacePrice = price;
      paceBars.push(scored);
      return [{ side: 'buy', symbol: SYM, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIP, client_id: id }];
    };

    // Scheduled pace-cycle re-buy has priority when due.
    if (cycleRebuy >= 0 && scored >= cycleRebuy) {
      if (qty === 0n || cash < TRANCHE) {
        if (qty === 0n || cycleDelays >= 3) {
          cycleRebuy = -1;
        } else {
          cycleRebuy += 1;
          cycleDelays += 1;
          return [];
        }
      } else {
        cycleRebuy = -1;
        return paceBuy();
      }
    }

    // A live pace tranche is owned by its own exit logic only: hold it
    // until its timed / stop / take-profit exit, never the main stop/peel.
    if (paceOpenBar >= 0 && qty > 0n) {
      const age = scored - paceOpenBar;
      const pmove = (price / pacePrice - 1) * 10000;
      if (age >= PACE_HOLD || pmove < -PACE_STOP_BPS || pmove > PACE_TP_BPS) {
        paceOpenBar = -1;
        lastSell = state.seq;
        const id = `p${nextPaceId++}`;
        const held = state.positions.get(SYM)!;
        const q = held.qty;
        const val = state.value(SYM, q);
        return [{ side: 'sell', symbol: SYM, qty: val < 2n * SELL_TARGET ? q : qtyFor(state, SELL_TARGET), max_slippage_bps: MAX_SLIP, client_id: id }];
      }
      return [];
    }

    if (qty > 0n) {
      const held = state.positions.get(SYM)!;
      const val = state.value(SYM, held.qty);
      const pnl = held.cost > 0n ? Number((val * 10000n) / held.cost) - 10000 : 0;
      if (posMode === 'range') {
        // Mean-reversion scalp: price-based exits vs its entry close.
        const pmove = rangeEntry > 0 ? (price / rangeEntry - 1) * 10000 : pnl;
        if (pmove > MR_TP_BPS || pmove < -MR_STOP_BPS) {
          posMode = null;
          rangeEntry = 0;
          lastSell = state.seq;
          return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: MAX_SLIP, client_id: `m${nextMainId++}` }];
        }
        return [];
      }
      // Trend position: trend exits, whatever the regime says right now.
      if (pnl < -STOP_BPS) {
        posMode = null;
        cycleRebuy = -1;
        lastSell = state.seq;
        return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: MAX_SLIP, client_id: `m${nextMainId++}` }];
      }
      if (r5 < -EXIT_BPS && state.seq - lastSell >= 1) {
        const q = val < 2n * SELL_TARGET ? held.qty : qtyFor(state, SELL_TARGET);
        lastSell = state.seq;
        return [{ side: 'sell', symbol: SYM, qty: q, max_slippage_bps: MAX_SLIP, client_id: `m${nextMainId++}` }];
      }
      // Pyramid adds (either regime: a trend position is fed in both).
      const tranches = Number(val / TRANCHE);
      const enter = r5 > ENTER_BPS || (r3 !== null && r3 > FAST_ENTER_BPS);
      if (enter && (r60 === null || r60 > 0 || behindMain) && tranches < MAX_TRANCHES && cash >= TRANCHE && state.seq - lastBuy >= ADD_GAP) {
        lastBuy = state.seq;
        return [{ side: 'buy', symbol: SYM, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIP, client_id: `m${nextMainId++}` }];
      }
      // Pace buy while holding (cash suffices to fill it).
      if (paceOk && behind && cash >= TRANCHE && state.seq - lastPaceBuy >= PACE_GAP && r3 !== null && r3 > 0) {
        return paceBuy();
      }
      // Pace cycle: sell one tranche, buy it back in PACE_HOLD bars.
      if (paceOk && behind && val >= 2n * SELL_TARGET && cycleRebuy < 0 && state.seq - lastPaceBuy >= PACE_GAP) {
        const id = `p${nextPaceId++}`;
        pendingCycleSellId = id;
        lastPaceBuy = state.seq;
        paceBars.push(scored);
        lastSell = state.seq;
        return [{ side: 'sell', symbol: SYM, qty: qtyFor(state, SELL_TARGET), max_slippage_bps: MAX_SLIP, client_id: id }];
      }
      return [];
    }

    // Flat: entries by current regime.
    if (mode === 'trend') {
      const enter = r5 > ENTER_BPS || (r3 !== null && r3 > FAST_ENTER_BPS);
      const strong = r20 !== null && r20 > STRONG_R20_BPS && r5 > STRONG_R5_BPS;
      const size = strong ? FIRST_STRONG : TRANCHE;
      if ((enter || strong) && (r60 === null || r60 > 0 || behindMain) && cash >= size) {
        lastBuy = state.seq;
        posMode = 'trend';
        return [{ side: 'buy', symbol: SYM, notional_quote_units: size, max_slippage_bps: MAX_SLIP, client_id: `m${nextMainId++}` }];
      }
    } else {
      // Range: mean-reversion dip first, else a small momentum entry.
      let hi30 = 0;
      for (let j = Math.max(0, closes.length - 30); j < closes.length; j++) if (closes[j] > hi30) hi30 = closes[j];
      const dd30 = hi30 > 0 ? (price / hi30 - 1) * 10000 : 0;
      const dip = dd30 < -DIP_DD_BPS && r5 > DIP_R5_BPS && (r60 === null || r60 > DIP_R60_BPS);
      if (dip && state.seq - lastMr >= MR_GAP && cash >= TRANCHE) {
        lastBuy = state.seq;
        lastMr = state.seq;
        posMode = 'range';
        rangeEntry = price;
        return [{ side: 'buy', symbol: SYM, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIP, client_id: `m${nextMainId++}` }];
      }
      const enter = r5 > ENTER_BPS || (r3 !== null && r3 > FAST_ENTER_BPS);
      if (enter && (r60 === null || r60 > 0 || behindMain) && cash >= TRANCHE) {
        lastBuy = state.seq;
        posMode = 'trend';
        return [{ side: 'buy', symbol: SYM, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIP, client_id: `m${nextMainId++}` }];
      }
    }

    // Pace keeper (flat): a cheap $100 round trip when behind pace.
    if (paceOk && behind && cash >= TRANCHE && state.seq - lastPaceBuy >= PACE_GAP && r3 !== null && r3 > 0) {
      return paceBuy();
    }
    return [];
  },
});
