// Pump.fun 6H Paper Sprint bot: "confirmed vertical, limit entry, ride the tail".
//
// Edge hypothesis: on pump.fun bonding curves the return distribution after a
// coin proves real demand is violently right-skewed. Most coins bleed to
// zero, a few run 5-50x in minutes. Buying every new coin pays 2.5 pct
// round-trip fees to hold the median loser; sniping the first candle fights
// 2-slot latency against faster bots. Instead this bot buys only after
// confirmation across many candles: price up at least +50 pct over the last
// ~75 slots, at least 3 distinct buyers, recent buy volume at least twice
// recent sell volume, price within 10 pct of its peak, and at least 5 SOL
// of real reserve so the 1%-of-reserve order cap allows a stake worth the
// tx fees. The buy itself is limit-style: max_slippage_bps = 50 means it
// fills only if the price did not run away during the 2-slot latency, and
// a rejection is retried while the signal is fresh (300 slots), so entries
// land on flat/dip prints instead of chasing the vertical. It then holds
// for the tail: sell all at +100 pct, cut at -7 pct (a confirmed vertical
// that dips 7 pct is broken; tight stops beat wide ones in dev because the
// losers gap), no trailing stop (trailing sold the tail on noise), and a
// 750-slot time stop so one of only 5 position slots is never parked in a
// dead coin. What kills the edge: a final window where verticals reliably
// reverse before confirmation, or where few coins reach 5 SOL reserve
// (then the late, small-stake relaxation below fills the 20-coin guardrail
// without risking the PnL the real signal earned).
//
// Deterministic: pure function of the hello/batch/orders/slot stream. No
// clock, no randomness, no network, no files.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
// Entry filters (round, principled values; see STRATEGY.md for validation).
const MIN_REAL_RESERVE = 5n * SOL; // cap = 1% of this = 0.05 SOL minimum stake
const MAX_STAKE = SOL / 2n; // 0.5 SOL per coin, still bounded by 1% of real reserve
const MIN_STAKE = SOL / 100n; // 0.01 SOL guardrail round-trip floor
const MOM_SLOTS = 75; // momentum lookback, ~30 seconds of candles
const MOM_MIN_PCT = 50; // confirmed vertical, not a drift
const MOM_MAX_PCT = 600; // already parabolic: latency would buy the top
const MIN_BUYERS = 3;
// Exits, in pct of entry price.
const TAKE_PROFIT_PCT = 100;
const STOP_LOSS_PCT = 7; // tight: a confirmed vertical that dips 7 pct is broken
const TRAIL_ARM_PCT = 10;
const TRAIL_PCT = 100; // effectively off: trailing exits sold the tail on noise in dev
const MAX_HOLD_SLOTS = 750;
const DEAD_SLOTS = 750; // no trade print for ~5 min: sell, free the slot
const BUY_SLIPPAGE_BPS = 50; // limit-style entry: fill only if price did not run away in latency
const SELL_SLIPPAGE_BPS = 1000;

interface Coin {
  buyers: Set<string>;
  buyVol: bigint;
  sellVol: bigint;
  history: { slot: number; price: number }[]; // thinned price checkpoints
  prints: { slot: number; buy: boolean; amt: bigint; user: string }[]; // recent flow
  peakPrice: number;
  createSlot: number;
  signalSlot: number; // first slot the entry signal fired; -1 = never
  lastTradeSlot: number;
  decided: boolean; // bought once or passed for good
}

const FLOW_SLOTS = 150; // recent-flow confirmation window
const SIGNAL_EXPIRY_SLOTS = 300; // retry window for rejected limit-style buys
const MAX_REAL_RESERVE = 60n * SOL; // past this the move is mature, not early
const MAX_AGE_SLOTS = 6000; // ~40 min from creation; older coins are not fresh verticals

interface Held {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's events into per-coin flow stats. The shim has
    // already updated state.curves with post-trade reserves.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            buyers: new Set(), buyVol: 0n, sellVol: 0n, history: [], prints: [],
            peakPrice: 0, createSlot: e.slot, signalSlot: -1,
            lastTradeSlot: e.slot, decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = {
            buyers: new Set(), buyVol: 0n, sellVol: 0n, history: [], prints: [],
            peakPrice: 0, createSlot: e.slot, signalSlot: -1,
            lastTradeSlot: e.slot, decided: false,
          };
          coins.set(e.mint, c);
        }
        const amt = BigInt(e.quote_amount);
        if (e.is_buy) { c.buyers.add(e.user); c.buyVol += amt; } else { c.sellVol += amt; }
        c.prints.push({ slot: e.slot, buy: e.is_buy, amt, user: e.user });
        while (c.prints.length > 0 && c.prints[0].slot < batch.slot - FLOW_SLOTS) c.prints.shift();
        c.lastTradeSlot = e.slot;
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > c.peakPrice) c.peakPrice = p;
        const last = c.history[c.history.length - 1];
        if (!last || e.slot - last.slot >= 5) c.history.push({ slot: e.slot, price: p });
        else last.price = p;
        // Keep only checkpoints that can still serve the momentum lookback.
        while (c.history.length > 2 && c.history[1].slot <= batch.slot - MOM_SLOTS - 5) c.history.shift();
      }
    }

    // Record fills: learn our true entry price from cost / tokens held.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h && f.side === 'sell') h.selling = false;
        // A rejected limit-style buy is information, not failure: the price
        // ran during latency. Allow re-deciding while the signal is fresh;
        // the next attempt fills only on a flat/dip print.
        if (f.side === 'buy') {
          const c = coins.get(f.mint);
          if (c && batch.slot - c.signalSlot <= SIGNAL_EXPIRY_SLOTS) c.decided = false;
        }
        continue;
      }
      if (f.side === 'buy') {
        const tokens = Number(BigInt(f.token_amount));
        const cost = Number(BigInt(f.quote_lamports));
        if (tokens > 0) {
          held.set(f.mint, {
            entryPrice: cost / tokens, peakPrice: cost / tokens,
            entrySlot: batch.slot, selling: false,
          });
          tradedMints.add(f.mint);
        }
      } else {
        held.delete(f.mint);
      }
    }

    // Exits first: freeing a slot matters more than a new buy.
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete || h.selling) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0) continue;
      if (p > h.peakPrice) h.peakPrice = p;
      const pct = (p / h.entryPrice - 1) * 100;
      const coin = coins.get(mint);
      const dead = coin !== undefined && batch.slot - coin.lastTradeSlot >= DEAD_SLOTS;
      const trailHit = h.peakPrice >= h.entryPrice * (1 + TRAIL_ARM_PCT / 100)
        && p <= h.peakPrice * (1 - TRAIL_PCT / 100);
      if (pct >= TAKE_PROFIT_PCT || pct <= -STOP_LOSS_PCT || trailHit
        || batch.slot - h.entrySlot >= MAX_HOLD_SLOTS || dead) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        h.selling = true;
        slotsFree += 1;
      }
    }

    // Guardrail relaxation: the final window is 6h (~54k slots) and needs
    // round trips on >=20 coins. If elapsed slots say we are behind pace,
    // lower the confirmation bar instead of failing the guardrail.
    const elapsed = batch.slot - firstSlot;
    // Final window is ~100k slots. Relax late and small: guardrail entries
    // at 0.03-0.05 SOL stake cannot sink the PnL the real signal earned.
    const relax = elapsed > 75_000 && tradedMints.size < 19 ? 2
      : elapsed > 50_000 && tradedMints.size < 12 ? 1 : 0;
    const momMin = [MOM_MIN_PCT, 35, 20][relax];
    const minReserve = relax > 0 ? 2n * SOL : MIN_REAL_RESERVE;
    const stakeCap = [MAX_STAKE, SOL / 20n, (SOL * 3n) / 100n][relax];

    // Entries: rank this batch's confirmed verticals by momentum, buy best.
    // Evaluated even with no free slot so signal expiry clocks start on time.
    {
      const candidates: { mint: string; mom: number; stake: bigint }[] = [];
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const c = coins.get(e.mint);
        const curve = state.curves.get(e.mint);
        if (!c || !curve || curve.complete || c.decided || held.has(e.mint)) continue;
        if (curve.real_quote_reserves < minReserve) continue;
        if (curve.real_quote_reserves > MAX_REAL_RESERVE) { c.decided = true; continue; }
        if (batch.slot - c.createSlot > MAX_AGE_SLOTS) { c.decided = true; continue; }
        if (c.buyers.size < MIN_BUYERS || c.buyVol < c.sellVol) continue;
        // Recent flow must still be buy-led: lifetime totals hide a dump
        // that started 20 candles ago.
        let recentBuy = 0n, recentSell = 0n;
        const recentBuyers = new Set<string>();
        for (const pr of c.prints) {
          if (pr.buy) { recentBuy += pr.amt; recentBuyers.add(pr.user); }
          else recentSell += pr.amt;
        }
        if (recentBuyers.size < 4 || recentBuy < recentSell * 2n) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p <= 0 || c.history.length === 0) continue;
        if (c.peakPrice > 0 && p < c.peakPrice * 0.9) continue; // buy strength, not the dip after
        let base = c.history[0].price;
        for (const hst of c.history) {
          if (hst.slot <= batch.slot - MOM_SLOTS) base = hst.price;
          else break;
        }
        if (base <= 0) continue;
        const mom = (p / base - 1) * 100;
        if (mom < momMin || mom > MOM_MAX_PCT) continue;
        // Signal expiry: the first confirmation starts a clock. If no slot
        // freed up within SIGNAL_EXPIRY_SLOTS, the vertical is stale and
        // buying it late is how v1 lost money; pass for good.
        if (c.signalSlot < 0) c.signalSlot = batch.slot;
        if (batch.slot - c.signalSlot > SIGNAL_EXPIRY_SLOTS) { c.decided = true; continue; }
        const cap = state.maxBuyLamports(e.mint);
        const stake = cap < stakeCap ? cap : stakeCap;
        if (stake < MIN_STAKE) continue;
        candidates.push({ mint: e.mint, mom, stake });
      }
      candidates.sort((a, b) => b.mom - a.mom);
      for (const cand of candidates) {
        if (orders.length >= maxOrders || slotsFree <= 0) break;
        if (free < cand.stake + tx) continue;
        orders.push({
          side: 'buy', mint: cand.mint, quote_lamports: cand.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const c = coins.get(cand.mint);
        if (c) c.decided = true;
        free -= cand.stake + tx;
        slotsFree -= 1;
      }
    }
    return orders;
  },
});
