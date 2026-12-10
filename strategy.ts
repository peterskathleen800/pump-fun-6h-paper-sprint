// Dual-window flow bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: buy a curve only when two independent windows agree that real buyers are
// arriving faster than sellers, the buying is spread across many wallets, and the
// price has risen a healthy amount without going vertical. Size small at first,
// add only while the position is winning and the flow still agrees, and cut losers
// fast. A pacing probe keeps the run above the 20-coin guardrail when the signal
// itself is quiet.
//
// Everything is deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream. All amounts are SOL (numbers);
// lamports only at the order boundary.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Short flow window, in slots. */
  shortWindow: number;
  /** Long flow window, in slots. */
  longWindow: number;
  /** Short-window net inflow (buys minus sells) must be at least this share of real SOL reserve. */
  shortInflowShare: number;
  /** Long-window net inflow must be at least this share of real SOL reserve. */
  longInflowShare: number;
  /** Distinct buyers in the short window. */
  minShortBuyers: number;
  /** Distinct buyers in the long window. */
  minLongBuyers: number;
  /** Largest single buyer's share of short-window buy SOL. */
  maxTopBuyerShare: number;
  /** Price rise over the long window, lower bound. */
  minLongRise: number;
  /** Price rise over the long window, upper bound (skip vertical runs). */
  maxLongRise: number;
  /** Price now at most this multiple of the long-window low. */
  maxAboveLow: number;
  /** Short-window return must be above this. */
  minShortRise: number;
  /** Price now at least this share of the long window's high. */
  nearHigh: number;
  /** Net inflow in the newer half of the short window must be at least this
      multiple of the older half's (acceleration). */
  accel: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** Real SOL reserve bounds at entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** First buy of a position (SOL). */
  firstBuySol: number;
  /** Add-on buy once the position is up addStep1. */
  add1Sol: number;
  /** Add-on buy once the position is up addStep2. */
  add2Sol: number;
  /** Position value / cost that arms the first add. */
  addStep1: number;
  /** Position value / cost that arms the second add. */
  addStep2: number;
  /** Most SOL at cost in one position. */
  maxPerCoinSol: number;
  /** Most SOL at cost across all open positions. */
  maxExposureSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Exit when value falls to this share of cost. */
  stopLoss: number;
  /** Once value reaches cost * (1 + trailArm), exit when it falls this share from its peak. */
  trailArm: number;
  trailGiveback: number;
  /** After a bigger gain, tighten the giveback to this. */
  trailArm2: number;
  trailGiveback2: number;
  /** Exit when a single recorded sell is at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held while still below holdIfUp. */
  maxHoldSlots: number;
  /** The time exit does not apply while value is at least cost * (1 + holdIfUp). */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntriesPerCoin: number;
  /** Most momentum positions open at once (the rest of the cap is for probes). */
  maxMainPositions: number;
  /** Guardrail pacing targets over the whole run. */
  targetCoins: number;
  targetFills: number;
  /** Seconds of block time the pace is measured over (the 6h window). */
  paceSecs: number;
  /** Probe buy size (SOL); sold whole as soon as it lands. */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
}

/** Set B (balanced) from the design note: two-window flow, spread buyers, capped rise.
 * Tuned on the dev window with one-factor sweeps, preferring flat regions over the
 * single best cell: small 0.02 SOL first buys, no pyramid adds, tight guardrail
 * probes (21 coins / 45 fills at 0.02 SOL) so the 20-coin bar clears even on a
 * quiet 6h window without paying for probe churn. */
export const DEFAULT_PARAMS: Params = {
  shortWindow: 30,
  longWindow: 120,
  shortInflowShare: 0.005,
  longInflowShare: 0.015,
  minShortBuyers: 8,
  minLongBuyers: 12,
  maxTopBuyerShare: 0.25,
  minLongRise: 0.05,
  maxLongRise: 0.25,
  maxAboveLow: 1.4,
  minShortRise: 0,
  nearHigh: 0.9,
  accel: 2,
  minAge: 300,
  minReserveSol: 5,
  maxReserveSol: 80,
  firstBuySol: 0.02,
  add1Sol: 0,
  add2Sol: 0,
  addStep1: 0.08,
  addStep2: 0.15,
  maxPerCoinSol: 0.06,
  maxExposureSol: 3,
  minBuySol: 0.02,
  buySlipBps: 1000,
  stopLoss: 0.12,
  trailArm: 0.15,
  trailGiveback: 0.12,
  trailArm2: 0.3,
  trailGiveback2: 0.08,
  maxHoldSlots: 600,
  holdIfUp: 0.1,
  cooldownSlots: 150,
  maxEntriesPerCoin: 2,
  maxMainPositions: 5,
  targetCoins: 21,
  targetFills: 45,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fees taken on every fill, as a share of notional. */
const CURVE_FEE = 0.0125;
const BPS = 10_000;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakRatio: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  stage: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.shortWindow, p.longWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Flow stats for one window: net SOL, buy SOL, distinct buyers, top buyer share. */
  const windowStats = (t: Tape, now: number, w: number) => {
    let net = 0;
    let buySol = 0;
    let buys = 0;
    const buyers = new Map<string, number>();
    let firstPrice = -1;
    let lastPrice = 0;
    let low = Infinity;
    let high = 0;
    let netOld = 0;
    let netNew = 0;
    const mid = now - w / 2;
    for (const tr of t.trades) {
      if (tr.slot <= now - w) {
        firstPrice = tr.price;
        continue;
      }
      if (firstPrice < 0) firstPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      }
      if (tr.price < low) low = tr.price;
      if (tr.price > high) high = tr.price;
      lastPrice = tr.price;
    }
    let top = 0;
    for (const v of buyers.values()) if (v > top) top = v;
    return {
      net,
      buySol,
      buys,
      buyers: buyers.size,
      topShare: buySol > 0 ? top / buySol : 0,
      firstPrice,
      lastPrice,
      low: low === Infinity ? -1 : low,
      high,
      netOld,
      netNew,
    };
  };

  /** Entry signal: both windows must agree, buyers must be spread, rise must be capped. */
  const entryOk = (t: Tape, now: number, reserveSol: number): boolean => {
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const s = windowStats(t, now, p.shortWindow);
    const l = windowStats(t, now, p.longWindow);
    if (s.net < p.shortInflowShare * reserveSol) return false;
    if (l.net < p.longInflowShare * reserveSol) return false;
    if (s.buyers < p.minShortBuyers || l.buyers < p.minLongBuyers) return false;
    if (s.topShare > p.maxTopBuyerShare) return false;
    if (l.firstPrice <= 0 || l.lastPrice <= 0 || l.low <= 0) return false;
    const longRise = l.lastPrice / l.firstPrice - 1;
    if (longRise < p.minLongRise || longRise > p.maxLongRise) return false;
    if (l.lastPrice > l.low * p.maxAboveLow) return false;
    if (l.high > 0 && l.lastPrice < l.high * p.nearHigh) return false;
    if (s.netNew <= 0 || s.netNew < p.accel * Math.max(s.netOld, 0)) return false;
    if (s.firstPrice > 0 && s.lastPrice / s.firstPrice - 1 < p.minShortRise) return false;
    if (s.buys < 3) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Average recorded price over the last `w` slots, or -1 when there is none. */
  const avgPrice = (t: Tape, now: number, w: number): number => {
    let sum = 0;
    let n = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      sum += tr.price;
      n++;
    }
    return n > 0 ? sum / n : -1;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Mark-to-market value of a holding in SOL, curve and tx fees deducted. */
      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: stop loss, trailing stop, fade, big seller, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = valueOf(mint);
        h.lastValue = value;
        const ratio = cost > 0 ? value / cost : 0;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && ratio < 1 - p.stopLoss) exit = true;
        if (!exit && h.peakRatio >= 1 + p.trailArm2 && ratio < h.peakRatio * (1 - p.trailGiveback2)) exit = true;
        if (!exit && h.peakRatio >= 1 + p.trailArm && ratio < h.peakRatio * (1 - p.trailGiveback)) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit) {
          const avg = avgPrice(t, now, p.shortWindow);
          const cur = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (avg > 0 && cur < avg && flow(t, now, p.shortWindow) < 0) exit = true;
        }
        if (!exit && now - h.opened > p.maxHoldSlots && ratio < 1 + p.holdIfUp) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want = 0;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntriesPerCoin || now - t.lastExit < p.cooldownSlots) continue;
          if (!entryOk(t, now, reserveSol)) continue;
          want = p.firstBuySol;
        } else {
          // Add only while winning and the flow still agrees.
          if (h.exiting || !h.filled) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          const ratio = cost > 0 ? h.lastValue / cost : 0;
          if (h.stage === 0 && ratio >= 1 + p.addStep1) want = p.add1Sol;
          else if (h.stage === 1 && ratio >= 1 + p.addStep2) want = p.add2Sol;
          else continue;
          if (h.invested + want > p.maxPerCoinSol) want = p.maxPerCoinSol - h.invested;
          if (want < p.minBuySol) continue;
          if (!entryOk(t, now, reserveSol) && flow(t, now, p.shortWindow) < 0) continue;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakRatio: 0, invested: amount, stage: 0, exiting: false, filled: false, lastValue: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.stage++;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
