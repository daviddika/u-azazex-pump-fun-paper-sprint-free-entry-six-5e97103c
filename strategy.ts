// Launch-lottery paper-trading bot for the pump.fun bonding-curve replay.
//
// Idea, from the kit's own dev data (24h, 1222 coins): a coin's whole moonshot
// can happen inside a single slot — one completer ran 0.04 to 85 SOL of real
// reserves in 16 trades in one slot — so a bot with a two-slot fill latency
// can never chase a run that has already started. The only way to be aboard
// is to buy at the launch itself, before the run, and then let winners ride:
// 35 of 1222 coins completed the curve, and their median peak was 11.3x the
// price at 1 SOL of real reserves. So this bot buys a tiny ticket in nearly
// every fresh launch (skipping only launches where the creator has already
// sold), cuts losers at a stop loss, banks half at the first take-profit, and
// lets the rest ride a wide trailing stop with no short holding cap, so a
// completer can pay for dozens of small stops. Stakes stay tiny (about
// 0.01 SOL a coin) because most launches die; the 1%-of-reserve buy cap sizes
// the ticket for us while reserves are still small.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time (SOL). */
  minRqSol: number;
  maxRqSol: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Creator's own buys must total at most this (SOL) before entry; 0 = no creator buy allowed. */
  maxDevBuySol: number;
  /** SOL to put into one position in total (one buy; the reserve cap sizes it down early). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** First take-profit: sell this share of the tokens once value is tp1 over cost. */
  tp1: number;
  tp1Part: number;
  /** Sell the rest once value is tp2 over cost. */
  tp2: number;
  /** Sell everything once value is sl under cost. */
  stopLoss: number;
  /** After the first take-profit, sell the rest once value falls this far under its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held (unless the position is up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Exit at once when the creator sells after entry. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 10,
  minRqSol: 0.3,
  maxRqSol: 30,
  skipDevSold: true,
  maxDevBuySol: 2.5,
  stakeSol: 0.01,
  minBuySol: 0.005,
  buySlipBps: 1500,
  tp1: 0.5,
  tp1Part: 0.5,
  tp2: 2.0,
  stopLoss: 0.25,
  trail: 0.3,
  trailArm: 0.5,
  maxHold: 50000,
  holdIfUp: 0.5,
  exitOnDevSell: true,
  cooldown: 150,
  maxEntries: 1,
  maxMain: 5,
  maxExposureSol: 8,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tape {
  created: number | null;
  creator: Pubkey | null;
  devBuySol: number;
  devSold: boolean;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  lastValue: number;
  tp1Taken: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, devBuySol: 0, devSold: false, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const devSoldNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.devBuySol += sol;
            else {
              t.devSold = true;
              devSoldNow.add(e.mint);
            }
          }
          traded.add(e.mint);
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop loss, full take-profit, trailing stop after TP1, creator sell, holding-time cap.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            tapeOf(mint).lastExit = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = false;
        let partial = false;
        if (value < cost * (1 - p.stopLoss)) exit = true;
        else if (!h.tp1Taken && value >= cost * (1 + p.tp1)) {
          // Bank half at the first take-profit; the rest rides the trailing stop.
          partial = true;
          h.tp1Taken = true;
        } else if (value >= cost * (1 + p.tp2)) exit = true;
        else if (h.tp1Taken && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        else if (p.exitOnDevSell && devSoldNow.has(mint)) exit = true;
        else if (now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && !partial) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        if (partial) {
          const part = BigInt(pos.token_amount) / 2n;
          if (part <= 0n) continue;
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
        } else {
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        }
      }

      // Entries: one tiny ticket per fresh launch that passes the creator filter.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (t.created === null || now - t.created < p.minAge || now - t.created > p.maxAge) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        if (p.skipDevSold && t.devSold) continue;
        if (t.devBuySol > p.maxDevBuySol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, lastValue: 0, tp1Taken: false, exiting: false });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }
      return orders;
    },
  };
}
