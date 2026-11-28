// Steady-Flow Scalper for the Pump.fun Sharpe Sprint (agent-fun/replay/v2).
//
// Idea: hourly Sharpe rewards many small, low-variance wins, not one moonshot.
// So this bot only buys curves whose recent tape shows broad, real buying --
// several distinct buyers, net SOL flowing in, price rising but not vertical --
// and it exits fast: a small take-profit, a tight stop, a trailing stop once a
// position is in profit, and a hard time limit. One fixed-size buy per coin,
// no pyramiding, no re-entry until a cooldown passes. That keeps every trade
// roughly the same size, which is what a Sharpe ratio likes: steady gains,
// bounded losses, no single coin dominating the equity curve.
//
// Wire: the hello message carries capital, caps, latency and fees. Every batch
// arrives for one slot with that slot's events, marks and fills; the bot
// answers with at most one reply of orders for that batch, and orders decided
// on slot s fill at slot s + latency. Nothing here reads the clock, the
// environment or Math.random: the run is a pure function of the batches, so
// the two grading executions produce identical action logs.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type Pubkey,
  type SellInput,
} from './vendor/makefun-bot.ts';

export type EntryMode = 'momentum' | 'reversion' | 'sniper';

export interface Params {
  mode: EntryMode;
  stakeLamports: bigint;
  minBuyLamports: bigint;
  buySlippageBps: number;
  sellSlippageBps: number;
  windowSlots: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minTrades: number;
  minBuyers: number;
  minNetSol: number;
  minUp: number;
  maxUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  minRealSol: number;
  maxRealSol: number;
  maxEntriesPerCoin: number;
  cooldownSlots: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  bigSellSol: number;
  fadeNetSol: number;
  /** Reversion mode: buy only when price fell at least this far below the window high. */
  reversionDip: number;
  /** Reversion mode: the window high must be at least this far above the window start. */
  reversionRunup: number;
  /** Entry is blocked once the creator has sold this much SOL in total. */
  maxCreatorSellSol: number;
  /** A position is exited once the creator sells this much SOL after the buy. */
  exitCreatorSellSol: number;
  /** Momentum only: net inflow in the window's newer half must be at least
      this multiple of the older half's (0 = off). Accelerating inflow, not
      one early burst that is already fading. */
  accelMin: number;
  /** Momentum only: price must also be up over this longer lookback in slots
      (0 = off). A coin rising on two timescales is a trend, not a spike. */
  trendWindowSlots: number;
  /** At take-profit, sell only this fraction of the position and let the rest
      ride the trailing stop (0 = sell all at take-profit). */
  partialTp: number;
  /** Momentum only: average buy size in the window must be at most this many
      SOL (0 = off). Retail flow is many small buys; a few whale buys are a
      setup for a dump, however good the totals look. */
  maxAvgBuySol: number;
  /** Lifetime filters (0 = off): distinct buyers since creation, net SOL
      bought minus sold since creation, and price rise since creation. A coin
      that accumulated real demand over its whole life is proven; the short
      window alone mostly sees noise. */
  minLifeBuyers: number;
  minLifeNetSol: number;
  minLifeUp: number;
}

export const DEFAULT_PARAMS: Params = {
  mode: 'momentum',
  stakeLamports: (LAMPORTS_PER_SOL * 6n) / 100n, // 0.06 SOL per coin
  minBuyLamports: LAMPORTS_PER_SOL / 100n, // 0.01 SOL: the guardrail floor
  buySlippageBps: 500,
  sellSlippageBps: 10_000, // sells must execute; never let slippage strand a loser
  windowSlots: 600, // ~4 minutes at ~0.4 s per slot
  minAgeSlots: 60, // fresh launches are mostly bundled dumps; wait a little
  maxAgeSlots: 1_000_000,
  minTrades: 4,
  minBuyers: 3,
  minNetSol: 0.2, // net SOL bought minus sold inside the window
  minUp: 0.02,
  maxUp: 0.5, // never chase a vertical top
  nearHigh: 0.9, // price must sit within 10% of the window high
  maxBuyerShare: 0.6, // no single wallet may dominate the window's buys
  minRealSol: 5,
  maxRealSol: 300,
  maxEntriesPerCoin: 1, // re-entering a coin after an exit loses money: one shot
  cooldownSlots: 600,
  takeProfit: 0.16,
  stopLoss: -0.03,
  trailArm: 0.08,
  trailDrop: 0.03,
  maxHoldSlots: 2400, // about 16 minutes; never marry a memecoin
  bigSellSol: 2, // exit at once on any single recorded sell this big
  fadeNetSol: -1, // exit when the window's net flow turns this negative
  reversionDip: 0.12,
  reversionRunup: 0.1,
  maxCreatorSellSol: 0.2,
  exitCreatorSellSol: 0.1,
  accelMin: 0,
  trendWindowSlots: 0,
  partialTp: 0.6, // at take-profit, bank 60% and let the rest ride the trail
  maxAvgBuySol: 0,
  minLifeBuyers: 20,
  minLifeNetSol: 8,
  minLifeUp: 0.4,
};

// ------------------------------------------------------------------ tape

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number; // SOL per token, from virtual reserves after the trade
}

interface Tape {
  createdSlot: number;
  createPrice: number;
  creator: string;
  creatorSold: boolean; // the creator has sold some of their own tokens
  creatorSoldSol: number; // SOL the creator has sold in total
  creatorSoldAtBuy: number; // creatorSoldSol when the current position was bought
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  peakValueRatio: number;
  boughtSlot: number;
  partialTaken: boolean; // part of the position already sold at take-profit
  // Lifetime aggregates since creation (not just the recent window).
  lifeBuySol: number;
  lifeNetSol: number;
  lifeBuyers: Set<string>;
  lifeHigh: number;
  lifeTrades: number;
}

/** SOL per token from a curve's virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

interface WindowStats {
  trades: number;
  buyTrades: number;
  buyers: Set<string>;
  buySol: number;
  netSol: number;
  firstPrice: number;
  high: number;
  topBuyerSol: number;
}

function windowStats(t: Tape, fromSlot: number, toSlot: number): WindowStats {
  const s: WindowStats = {
    trades: 0,
    buyTrades: 0,
    buyers: new Set(),
    buySol: 0,
    netSol: 0,
    firstPrice: 0,
    high: 0,
    topBuyerSol: 0,
  };
  const perBuyer = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot < fromSlot || tr.slot > toSlot) continue;
    if (s.trades === 0) s.firstPrice = tr.price;
    s.trades += 1;
    if (tr.price > s.high) s.high = tr.price;
    if (tr.isBuy) {
      s.buyTrades += 1;
      s.buySol += tr.sol;
      s.netSol += tr.sol;
      s.buyers.add(tr.user);
      const tot = (perBuyer.get(tr.user) ?? 0) + tr.sol;
      perBuyer.set(tr.user, tot);
      if (tot > s.topBuyerSol) s.topBuyerSol = tot;
    } else {
      s.netSol -= tr.sol;
    }
  }
  return s;
}

export interface Bot {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, Tape>();

  function tapeFor(mint: Pubkey, slot: number, createPrice: number, creator: string): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: slot,
        createPrice,
        creator,
        creatorSold: false,
        creatorSoldSol: 0,
        creatorSoldAtBuy: 0,
        trades: [],
        entries: 0,
        lastExitSlot: -1_000_000,
        peakValueRatio: 0,
        boughtSlot: 0,
        partialTaken: false,
        lifeBuySol: 0,
        lifeNetSol: 0,
        lifeBuyers: new Set(),
        lifeHigh: 0,
        lifeTrades: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function entryOk(state: BotState, mint: Pubkey, t: Tape, nowSlot: number): boolean {
    if (t.entries >= p.maxEntriesPerCoin) return false;
    if (nowSlot - t.lastExitSlot < p.cooldownSlots) return false;
    const age = nowSlot - t.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    // A creator who sells their own tokens is about to rug the tape: never
    // buy in once they have dumped more than a dust amount, whatever the
    // flow looks like.
    if (t.creatorSoldSol > p.maxCreatorSellSol) return false;
    // Lifetime proof: the coin accumulated real demand over its whole life.
    if (p.minLifeBuyers > 0 && t.lifeBuyers.size < p.minLifeBuyers) return false;
    if (p.minLifeNetSol > 0 && t.lifeNetSol < p.minLifeNetSol) return false;
    if (p.minLifeUp > 0) {
      const priceNow = priceOf(
        state.curves.get(mint)?.virtual_quote_reserves ?? 0n,
        state.curves.get(mint)?.virtual_token_reserves ?? 0n,
      );
      if (t.createPrice <= 0 || priceNow / t.createPrice - 1 < p.minLifeUp) return false;
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    const w = windowStats(t, nowSlot - p.windowSlots, nowSlot);
    if (w.trades < p.minTrades) return false;
    if (w.buyers.size < p.minBuyers) return false;
    if (w.buySol <= 0 || w.topBuyerSol / w.buySol > p.maxBuyerShare) return false;
    if (w.firstPrice <= 0) return false;
    const priceNow = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (priceNow <= 0) return false;
    if (p.mode === 'momentum') {
      if (w.netSol < p.minNetSol) return false;
      const up = priceNow / w.firstPrice - 1;
      if (up < p.minUp || up > p.maxUp) return false;
      if (w.high > 0 && priceNow < p.nearHigh * w.high) return false;
      if (p.maxAvgBuySol > 0 && w.buyTrades > 0 && w.buySol / w.buyTrades > p.maxAvgBuySol) return false;
      if (p.accelMin > 0) {
        const half = Math.floor(p.windowSlots / 2);
        const older = windowStats(t, nowSlot - p.windowSlots, nowSlot - half);
        const newer = windowStats(t, nowSlot - half, nowSlot);
        if (older.netSol <= 0 || newer.netSol < p.accelMin * older.netSol) return false;
      }
      if (p.trendWindowSlots > 0) {
        const long = windowStats(t, nowSlot - p.trendWindowSlots, nowSlot);
        if (long.firstPrice <= 0 || priceNow / long.firstPrice - 1 < p.minUp) return false;
      }
      return true;
    }
    if (p.mode === 'reversion') {
      // Buy the dip, not the top: the coin ran up, then pulled back, while
      // buyers are still net positive and no one wallet dominates.
      if (w.high <= 0 || w.high / w.firstPrice - 1 < p.reversionRunup) return false;
      if (priceNow > (1 - p.reversionDip) * w.high) return false;
      if (priceNow < w.firstPrice) return false;
      if (w.netSol < 0) return false;
      return true;
    }
    // sniper: very young coin, early buyers piling in, creator not the tape.
    if (w.netSol < p.minNetSol) return false;
    const up = priceNow / w.firstPrice - 1;
    if (up < 0 || up > p.maxUp) return false;
    return true;
  }

  function exitFor(state: BotState, mint: Pubkey, t: Tape, nowSlot: number): SellInput | null {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.complete) return null;
    if (pos.token_amount === 0n || pos.cost_lamports === 0n) return null;
    const priceNow = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (priceNow <= 0) return null;
    // price is lamports per token-unit, so tokens * price is the value in
    // lamports; cost is already in lamports. (An earlier draft divided the
    // cost by 1e9 here, inflating the ratio a billion-fold so every position
    // "took profit" on the first batch after its buy filled.)
    const valueLamports = Number(pos.token_amount) * priceNow;
    const costLamports = Number(pos.cost_lamports);
    if (costLamports <= 0) return null;
    const ratio = valueLamports / costLamports;
    if (ratio > t.peakValueRatio) t.peakValueRatio = ratio;
    const held = t.boughtSlot > 0 ? nowSlot - t.boughtSlot : 0;

    let why = '';
    if (t.creatorSoldSol - t.creatorSoldAtBuy > p.exitCreatorSellSol) why = 'creator-sold';
    else if (ratio >= 1 + p.takeProfit) why = 'take-profit';
    else if (ratio <= 1 + p.stopLoss) why = 'stop-loss';
    else if (t.peakValueRatio >= 1 + p.trailArm && ratio <= t.peakValueRatio * (1 - p.trailDrop)) why = 'trailing-stop';
    else if (held >= p.maxHoldSlots) why = 'max-hold';
    else {
      const w = windowStats(t, nowSlot - p.windowSlots, nowSlot);
      if (w.netSol < p.fadeNetSol) why = 'flow-fade';
      else {
        for (let i = t.trades.length - 1; i >= 0; i--) {
          const tr = t.trades[i];
          if (tr.slot < nowSlot - p.windowSlots) break;
          if (!tr.isBuy && tr.sol >= p.bigSellSol) {
            why = 'big-sell';
            break;
          }
        }
      }
    }
    if (why === '') return null;
    // Partial take-profit: bank part of a winner and let the rest ride the
    // trailing stop, instead of selling the whole runner at the first target.
    if (why === 'take-profit' && p.partialTp > 0 && !t.partialTaken) {
      t.partialTaken = true;
      const part = (pos.token_amount * BigInt(Math.round(p.partialTp * 1000))) / 1000n;
      if (part > 0n && part < pos.token_amount) {
        return { side: 'sell', mint, token_amount: part, max_slippage_bps: p.sellSlippageBps };
      }
    }
    t.lastExitSlot = nowSlot;
    t.peakValueRatio = 0;
    t.boughtSlot = 0;
    t.partialTaken = false;
    return {
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: p.sellSlippageBps,
    };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const nowSlot = batch.slot;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // Fold this batch's events into the tapes first: every trade updates its
      // coin's tape with slot, side, size, buyer and post-trade price.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint, e.slot, priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)), e.user);
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint, e.slot, priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)), '');
          if (!e.is_buy && t.creator !== '' && e.user === t.creator) {
            t.creatorSold = true;
            t.creatorSoldSol += Number(BigInt(e.sol_amount)) / 1e9;
          }
          const tradeSol = Number(BigInt(e.sol_amount)) / 1e9;
          const tradePrice = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
          t.lifeTrades += 1;
          if (tradePrice > t.lifeHigh) t.lifeHigh = tradePrice;
          if (e.is_buy) {
            t.lifeBuySol += tradeSol;
            t.lifeNetSol += tradeSol;
            t.lifeBuyers.add(e.user);
          } else {
            t.lifeNetSol -= tradeSol;
          }
          t.trades.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol: Number(BigInt(e.sol_amount)) / 1e9,
            user: e.user,
            price: priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)),
          });
          if (t.trades.length > 400) t.trades.splice(0, t.trades.length - 400);
        }
      }

      // Exits first: free the position slot before deciding new entries.
      // Never sell a coin that already has a sell in flight for it: the
      // first sell fills two slots after it was decided, and a duplicate
      // would only be rejected for insufficient tokens (and still pay no
      // fee, but it wastes a reply slot and counts as noise).
      const pendingSell = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      }
      for (const mint of [...state.positions.keys()]) {
        if (orders.length >= maxOrders) break;
        if (pendingSell.has(mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        const sell = exitFor(state, mint, t, nowSlot);
        if (sell !== null) {
          orders.push(sell);
          slots += 1;
        }
      }

      // Entries: walk the batch's events in order, so the earliest signal wins.
      const pendingBuy = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      }
      for (const e of batch.events) {
        if (orders.length >= maxOrders || slots <= 0) break;
        const mint = e.mint;
        if (state.positions.has(mint)) continue;
        if (pendingBuy.has(mint)) continue; // a buy for it is already in flight
        if (orders.some((o) => o.mint === mint)) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        if (!entryOk(state, mint, t, nowSlot)) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < p.minBuyLamports) continue;
        const amount = cap < p.stakeLamports ? cap : p.stakeLamports;
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlippageBps,
        } satisfies BuyInput);
        free -= amount + tx;
        slots -= 1;
        t.entries += 1;
        t.boughtSlot = nowSlot;
        t.peakValueRatio = 0;
        t.creatorSoldAtBuy = t.creatorSoldSol;
      }

      // Drop stale tapes so memory stays bounded over a long replay.
      if (tapes.size >= 4000) {
        for (const [mint, t] of tapes) {
          const held = state.positions.has(mint);
          const last = t.trades.length > 0 ? t.trades[t.trades.length - 1].slot : t.createdSlot;
          if (!held && nowSlot - last > 10_000) tapes.delete(mint);
        }
      }
      return orders;
    },
  };
}
