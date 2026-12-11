// Sharpest paper sprint bot: capital preservation first, upside second.
//
// The reward bar is finishing above holding cash, so this bot is built to
// lose slowly at worst and let a few early winners pay for everything.
// Two entry lanes, both small:
//   1. Early lane: buy within a few slots of creation, before momentum
//      buyers arrive, only when the launch does not look like a rug
//      (modest creator buy, creator has not sold, few opening wallets,
//      real SOL already in the curve).
//   2. Confirmed lane: a coin that survived its first minutes with deep
//      real reserves and one-sided recent buy flow from many wallets,
//      bought small because late entries usually buy the top.
// Exits are mechanical: a hard stop, half off at the first target, then a
// trailing stop so a runner can run without giving it all back. A global
// loss budget stops new entries once the day is going wrong, and tiny
// pacing probes keep the distinct-coin count on schedule for the
// guardrail without risking real size. No clock, no environment, no
// randomness: every decision is a pure function of the batches received.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

interface TradeMark {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
  price: number; // virtual quote per virtual token, scaled
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  createPrice: number;
  creatorBuySol: number;
  creatorSold: boolean;
  openingBuyers: Set<string>;
  trades: TradeMark[]; // recent window only, capped
  lastPrice: number;
  entered: boolean;
}

interface Held {
  entrySlot: number;
  peakRatio: number; // best estimated value / cost seen
  halfTaken: boolean;
  probe: boolean;
  sellPending: boolean;
}

export interface Params {
  earlySizeSol: number;
  confirmedSizeSol: number;
  probeSizeSol: number;
  maxOpen: number;
  lossBudgetSol: number;
  stopRatio: number;
  targetRatio: number;
  trailDrop: number;
}

export const DEFAULT_PARAMS: Params = {
  earlySizeSol: 0.08,
  confirmedSizeSol: 0.06,
  probeSizeSol: 0.02,
  maxOpen: 12,
  lossBudgetSol: 0.35,
  stopRatio: 0.93,
  targetRatio: 1.15,
  trailDrop: 0.1,
};

// A 6-hour final at roughly 400ms slots.
const EXPECTED_SLOTS = 54_000;
const DISTINCT_TARGET = 26;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const traded = new Set<string>();
  let startSlot = -1;
  let startCash = 0n;

  const priceOf = (vQuote: bigint, vToken: bigint): number =>
    vToken === 0n ? 0 : Number(vQuote) / Number(vToken);

  // Estimated SOL back from selling `tokens` into the curve now, after a
  // conservative 1.5% haircut for curve/creator fees and impact drift.
  function sellValue(state: BotState, mint: string, tokens: bigint): number {
    const c = state.curves.get(mint);
    if (!c || tokens === 0n) return 0;
    const out =
      (Number(tokens) * Number(c.virtual_quote_reserves)) /
      (Number(c.virtual_token_reserves) + Number(tokens));
    return (out / 1e9) * 0.985;
  }

  function flow(coin: Coin, slot: number, window: number) {
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    let firstPrice = 0;
    for (const t of coin.trades) {
      if (slot - t.slot > window) continue;
      if (firstPrice === 0) firstPrice = t.price;
      buy += t.buySol;
      sell += t.sellSol;
      if (t.buySol > 0) buyers.add(t.user);
    }
    return { buy, sell, buyers: buyers.size, firstPrice };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot < 0) {
      startSlot = slot;
      startCash = state.cash;
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // Fold fills into bookkeeping.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h) h.sellPending = false;
        continue;
      }
      if (f.side === 'buy') {
        traded.add(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            entrySlot: slot,
            peakRatio: 1,
            halfTaken: false,
            probe: BigInt(f.quote_lamports) <= sol(p.probeSizeSol * 1.6),
            sellPending: false,
          });
        }
      } else {
        const h = held.get(f.mint);
        if (h) h.sellPending = false;
        if (!state.positions.has(f.mint)) held.delete(f.mint);
      }
    }
    // Positions the harness closed for us (complete / flatten / writeoff).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingBuy = [...state.pending.values()].some(
          (o) => o.order.side === 'buy' && o.order.mint === mint,
        );
        if (!pendingBuy) held.delete(mint);
      }
    }

    // Fold events into per-coin memory.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          mint: e.mint,
          creator: e.creator,
          createdSlot: e.slot,
          createPrice: price,
          creatorBuySol: 0,
          creatorSold: false,
          openingBuyers: new Set(),
          trades: [],
          lastPrice: price,
          entered: false,
        });
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          coin = {
            mint: e.mint,
            creator: e.creator,
            createdSlot: e.slot,
            createPrice: 0,
            creatorBuySol: 0,
            creatorSold: false,
            openingBuyers: new Set(),
            trades: [],
            lastPrice: 0,
            entered: false,
          };
          coins.set(e.mint, coin);
        }
        const amountSol = Number(BigInt(e.quote_amount)) / 1e9;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coin.lastPrice = price;
        if (e.is_buy) {
          if (e.user === coin.creator) coin.creatorBuySol += amountSol;
          if (slot - coin.createdSlot <= 6) coin.openingBuyers.add(e.user);
        } else if (e.user === coin.creator) {
          coin.creatorSold = true;
        }
        coin.trades.push({
          slot: e.slot,
          buySol: e.is_buy ? amountSol : 0,
          sellSol: e.is_buy ? 0 : amountSol,
          user: e.user,
          price,
        });
        if (coin.trades.length > 240) coin.trades.splice(0, coin.trades.length - 240);
      }
    }
    // Keep memory bounded on a long replay: forget old, unheld, untraded coins.
    if (coins.size > 4000) {
      for (const [mint, coin] of coins) {
        if (coins.size <= 3000) break;
        if (!held.has(mint) && slot - coin.createdSlot > 3000) coins.delete(mint);
      }
    }

    // ---- Exits first: protecting capital beats finding the next entry.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (!h || !curve || curve.complete || h.sellPending) continue;
      const coin = coins.get(mint);
      const costSol = Number(pos.cost_lamports) / 1e9;
      if (costSol <= 0) continue;
      const valueSol = sellValue(state, mint, pos.token_amount);
      const ratio = valueSol / costSol;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = slot - h.entrySlot;
      const f = coin ? flow(coin, slot, 40) : { buy: 0, sell: 0, buyers: 0, firstPrice: 0 };

      let sellAll = false;
      let sellHalf = false;
      if (h.probe && age >= 3) sellAll = true; // probes are round trips, not holds
      else if (coin?.creatorSold) sellAll = true; // creator dumping: leave now
      else if (ratio <= p.stopRatio) sellAll = true; // hard stop
      else if (h.peakRatio >= p.targetRatio && ratio <= h.peakRatio * (1 - p.trailDrop)) sellAll = true;
      else if (!h.halfTaken && ratio >= p.targetRatio) sellHalf = true;
      else if (age >= 60 && ratio < 1.04) sellAll = true; // flat money is dead money
      else if (age >= 500) sellAll = true; // nothing is held forever
      else if (age >= 25 && ratio < 1.0 && f.sell > f.buy * 1.5 && f.sell > 0.5) sellAll = true;

      if (sellAll || sellHalf) {
        const tokens = sellHalf ? pos.token_amount / 2n : pos.token_amount;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 1500 });
          h.sellPending = true;
          if (sellHalf) h.halfTaken = true;
        }
      }
    }

    // ---- Entries, only while the loss budget and position caps allow.
    const equitySol =
      Number(state.cash) / 1e9 +
      [...state.positions].reduce((s, [m, pos]) => s + sellValue(state, m, pos.token_amount), 0);
    const pnlSol = equitySol - Number(startCash) / 1e9;
    const budgetLeft = pnlSol > -p.lossBudgetSol;
    // Shrink size as losses mount; never chase.
    const sizeScale = pnlSol >= 0 ? 1 : pnlSol > -0.15 ? 0.7 : 0.45;
    const openCount = state.committedPositionCount();
    const freeCash = state.freeCashLamports();
    let spentThisBatch = 0n;

    const tryBuy = (mint: string, wantSol: number, slippageBps: number): boolean => {
      if (orders.length >= cap) return false;
      const maxBuy = state.maxBuyLamports(mint);
      if (maxBuy === 0n) return false;
      let amount = sol(wantSol);
      const capAmount = (maxBuy * 90n) / 100n;
      if (amount > capAmount) amount = capAmount;
      if (amount < sol(0.015)) return false; // fees eat anything smaller
      if (amount + spentThisBatch + state.txFeeLamports() > freeCash) return false;
      // Keep a 0.5 SOL cash floor after this buy, not just before it: checking
      // only the pre-buy balance let a buy that started just above the floor
      // spend straight through it, leaving too little cash for exit fees and
      // later, better entries when the portfolio is already mostly deployed.
      if (freeCash - spentThisBatch - amount - state.txFeeLamports() < sol(0.5)) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: slippageBps });
      spentThisBatch += amount + state.txFeeLamports();
      const coin = coins.get(mint);
      if (coin) coin.entered = true;
      return true;
    };

    if (budgetLeft && openCount < Math.min(p.maxOpen, state.hello.caps.max_open_positions)) {
      // Lane 1: early, small, rug-filtered.
      const early: Coin[] = [];
      const confirmed: Coin[] = [];
      for (const coin of coins.values()) {
        if (coin.entered || held.has(coin.mint) || traded.has(coin.mint)) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        const age = slot - coin.createdSlot;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (coin.creatorSold) continue;
        if (age >= 1 && age <= 5) {
          const runUp = coin.createPrice > 0 ? coin.lastPrice / coin.createPrice : 1;
          if (
            realSol >= 0.8 &&
            coin.creatorBuySol <= 2.0 &&
            coin.openingBuyers.size <= 4 &&
            runUp <= 1.6
          ) {
            early.push(coin);
          }
        } else if (age >= 40 && age <= 900 && realSol >= 8) {
          const f = flow(coin, slot, 60);
          const drift = f.firstPrice > 0 ? coin.lastPrice / f.firstPrice : 1;
          if (f.buy >= 2 && f.buy >= f.sell * 3 && f.buyers >= 6 && drift >= 1.05 && drift <= 1.7) {
            confirmed.push(coin);
          }
        }
      }
      // Best early candidates first: most real SOL already committed.
      early.sort(
        (a, b) =>
          Number(state.curves.get(b.mint)!.real_quote_reserves) -
          Number(state.curves.get(a.mint)!.real_quote_reserves),
      );
      let buys = 0;
      for (const coin of early) {
        if (buys >= 3 || openCount + buys >= p.maxOpen) break;
        if (tryBuy(coin.mint, p.earlySizeSol * sizeScale, 800)) buys += 1;
      }
      for (const coin of confirmed) {
        if (buys >= 4 || openCount + buys >= p.maxOpen) break;
        if (tryBuy(coin.mint, p.confirmedSizeSol * sizeScale, 500)) buys += 1;
      }

      // Pacing probes: if distinct-coin count lags the guardrail pace,
      // risk the minimum on the most liquid coin not yet traded.
      const elapsed = Math.min(1, Math.max(0, (slot - startSlot) / EXPECTED_SLOTS));
      const wanted = Math.floor(DISTINCT_TARGET * elapsed);
      if (traded.size + buys < wanted && orders.length < cap) {
        let best: Coin | null = null;
        let bestReal = 0n;
        for (const coin of coins.values()) {
          if (coin.entered || held.has(coin.mint) || traded.has(coin.mint) || coin.creatorSold) continue;
          const curve = state.curves.get(coin.mint);
          if (!curve || curve.complete) continue;
          if (slot - coin.createdSlot > 2000) continue;
          if (curve.real_quote_reserves > bestReal && curve.real_quote_reserves >= sol(3)) {
            best = coin;
            bestReal = curve.real_quote_reserves;
          }
        }
        if (best) tryBuy(best.mint, p.probeSizeSol, 600);
      }
    }

    return orders.slice(0, cap);
  }

  return { onBatch };
}
