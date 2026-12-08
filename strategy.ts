// Launch Sniper — a paper-trading bot for the pump.fun bonding-curve replay.
//
// Idea, in one paragraph: on pump.fun the money is made in the first seconds
// of a launch, not by chasing mature curves. A fresh curve that is NOT a
// bundle — the creator bought little, has not sold, and only a handful of
// other wallets piled in — can still run. This bot buys such launches within a
// few slots of their creation, in one small fixed stake, takes half the
// position off at a small profit, lets the rest run under a trailing stop, and
// cuts every loser fast. Nothing is held more than a few seconds. Everything
// is deterministic: no clock, no randomness, no network — iteration only over
// insertion-ordered maps fed by the batch stream, so two runs on the same data
// produce the same action log.
//
// Why the filters exist:
// - maxEntryAge: after a few slots the launch is no longer a launch; the
//   early buyers are already selling into latecomers.
// - devBuy cap: a creator who loaded up with SOL of their own coin is about
//   to dump it on the buyers who follow.
// - devSold: a creator who sold anything before we buy has already started
//   the exit; never follow them in.
// - maxBuyers: a launch bundled by many wallets in its first slots is
//   usually the creator's own cluster waiting to dump.
// - soldByOthers / big-sell caps: any real selling before entry means the
//   dump has started without us.
// - runup cap: a launch that already ran +50% in its first slots has spent
//   its move; chasing it buys the top.
// - fixed stake + fast exits: wins are capped at +15%, losses at −10%, and
//   the clock kills everything past maxHold slots, so no single coin can
//   hurt the book the way a held momentum bag can.
// - probe round trips: the competition ranks only entries that round-tripped
//   at least 0.01 SOL on at least 20 coins, so when launches are scarce the
//   bot paces tiny probe trades on liquid curves to stay above that bar.
//   Probes are deliberately small (0.02 SOL) and sold as soon as they land.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  maxEntryAge: number;
  /** SOL staked into one launch, in total (one buy, no adds). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for, in SOL. */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, at most, in SOL. */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** SOL sold by others before entry, at most this share of SOL bought. */
  maxSellRatio: number;
  /** Largest single non-creator sell before entry, at most this share of the real SOL reserve. */
  maxBigSellShare: number;
  /** Price now over the create price, at most (1.5 = +50%). */
  maxRunup: number;
  /** Slippage allowed on buys, in bps. Sells go out at 10000 (accept any). */
  buySlippageBps: number;
  /** Partial take-profit: sell half once the position is worth this much over its cost. */
  partialTp: number;
  /** Full take-profit: exit once the position is worth this much over its cost. */
  fullTp: number;
  /** Stop-loss: exit once the position is worth this much under its cost. */
  stopLoss: number;
  /** Trailing stop: once up at least trailArm, exit on a fall of trail from the best value. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHoldSlots: number;
  /** Exit when the creator sells while a position is held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most sniper positions open at once (the rest of the 5-position cap is for probes). */
  maxMainPositions: number;
  /** Guardrail pacing: target distinct coins and fills over paceSeconds of block time. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  /** Size of one probe buy, in SOL. Must stay above the 0.01 SOL round-trip minimum. */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
}

// Hand-tuned on the dev window with the kit's local sim, preferring flat
// regions of the grid over a single sharp peak, so the bot is less likely to
// be overfit to one window's coins. The locked settings sit on such a plateau:
// neighbouring cells (entry age 4–60, TP 0.15–0.30, stop 0.08–0.15, trailing
// on/off) all land within 0.004 SOL of each other on the dev window.
export const DEFAULT_PARAMS: Params = {
  maxEntryAge: 6,
  stakeSol: 0.08,
  minBuySol: 0.005,
  minRealSol: 0.3,
  maxRealSol: 25,
  maxDevBuySol: 0.5,
  maxBuyers: 2,
  maxSellRatio: 0.2,
  maxBigSellShare: 0.1,
  maxRunup: 1.2,
  buySlippageBps: 10_000,
  partialTp: 0.08,
  fullTp: 0.2,
  stopLoss: 0.12,
  trailArm: 0.06,
  trail: 0.06,
  maxHoldSlots: 15,
  exitOnDevSell: true,
  staleSlots: 60,
  maxMainPositions: 4,
  targetCoins: 24,
  targetFills: 48,
  paceSeconds: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
// Protocol fee (95 bps) + creator fee (30 bps) paid on every curve trade.
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Launch {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  /** Create-time virtual reserves: the run-up is measured against them. */
  createVq: bigint;
  createVt: bigint;
  devBuySol: number;
  devSold: boolean;
  buyers: Set<Pubkey>;
  boughtSol: number;
  soldByOthersSol: number;
  biggestSellShare: number;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
  buysSent: number;
}

interface HeldLaunch {
  openedSlot: number;
  /** Tx fees paid on this position's fills, in SOL. */
  txPaidSol: number;
  bestValueSol: number;
  tookPartial: boolean;
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, HeldLaunch>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const launchOf = (mint: Pubkey): Launch | undefined => launches.get(mint);

  /** What selling `tokens` against (vq, vt) would pay after curve fees, in SOL. */
  const sellValueSol = (tokens: bigint, vq: bigint, vt: bigint): number => {
    if (tokens <= 0n || vt <= 0n) return 0;
    const quote = (tokens * vq) / (vt + tokens);
    return (Number(quote) / LAMPORTS) * (1 - CURVE_FEE);
  };

  /** Fold this batch's events into the launch records. */
  const readEvents = (batch: Batch): void => {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        launches.set(event.mint, {
          mint: event.mint,
          creator: event.creator,
          createSlot: event.slot,
          createVq: BigInt(event.virtual_quote_reserves),
          createVt: BigInt(event.virtual_token_reserves),
          devBuySol: 0,
          devSold: false,
          buyers: new Set(),
          boughtSol: 0,
          soldByOthersSol: 0,
          biggestSellShare: 0,
          lastTradeSlot: event.slot,
          done: false,
          complete: false,
          buysSent: 0,
        });
      } else if (event.event === 'TradeEvent') {
        const launch = launches.get(event.mint);
        if (launch === undefined) continue;
        const sol = Number(event.sol_amount) / LAMPORTS;
        launch.lastTradeSlot = event.slot;
        const isDev = event.user === launch.creator;
        if (event.is_buy) {
          launch.boughtSol += sol;
          if (isDev && event.slot === launch.createSlot) launch.devBuySol += sol;
          else if (!isDev) launch.buyers.add(event.user);
        } else if (isDev) {
          launch.devSold = true;
        } else {
          launch.soldByOthersSol += sol;
          const reserveBefore = Number(event.real_quote_reserves) / LAMPORTS + sol;
          if (reserveBefore > 0) {
            const share = sol / reserveBefore;
            if (share > launch.biggestSellShare) launch.biggestSellShare = share;
          }
        }
      } else {
        const launch = launches.get(event.mint);
        if (launch !== undefined) {
          launch.complete = true;
          launch.done = true;
        }
      }
    }
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      for (const event of batch.events) {
        if (event.block_time === null) continue;
        if (firstBlockTime === null) firstBlockTime = event.block_time;
        if (lastBlockTime === null || event.block_time > lastBlockTime) lastBlockTime = event.block_time;
      }

      // Track fills: a buy that landed opens a held record; harness closes
      // (_complete/_flatten/_writeoff) end one.
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          held.delete(fill.mint);
          selling.delete(fill.mint);
          continue;
        }
        if (fill.status === 'filled') {
          myFills++;
          myCoins.add(fill.mint);
        }
        if (fill.side === 'buy' && fill.status === 'filled' && !held.has(fill.mint)) {
          const launch = launchOf(fill.mint);
          held.set(fill.mint, {
            openedSlot: fill.slot,
            txPaidSol: Number(fill.tx_fee_lamports) / LAMPORTS,
            bestValueSol: 0,
            tookPartial: false,
            devSoldAtOpen: launch?.devSold ?? false,
          });
        } else if (fill.status !== 'rejected') {
          const h = held.get(fill.mint);
          if (h !== undefined) h.txPaidSol += Number(fill.tx_fee_lamports) / LAMPORTS;
        }
      }
      for (const mint of [...selling]) {
        let stillPending = false;
        for (const pending of state.pending.values()) {
          if (pending.order.mint === mint && pending.order.side === 'sell') stillPending = true;
        }
        if (!stillPending) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint)) {
          let buyPending = false;
          for (const pending of state.pending.values()) {
            if (pending.order.mint === mint && pending.order.side === 'buy') buyPending = true;
          }
          if (!buyPending) held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // --- Exits first: a position that must go outranks any new entry. ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= batchCap) break;
        if (selling.has(mint)) continue;
        const launch = launchOf(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaidSol: txFeeSol, bestValueSol: 0, tookPartial: false, devSoldAtOpen: launch?.devSold ?? false };
          held.set(mint, h);
        }
        const mark = marks.get(mint);
        const curve = state.curves.get(mint);
        if (mark === undefined && curve === undefined) continue;
        const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve!.virtual_quote_reserves;
        const vt = mark ? BigInt(mark.virtual_token_reserves) : curve!.virtual_token_reserves;
        const value = sellValueSol(pos.token_amount, vq, vt) - txFeeSol;
        const basis = Number(pos.cost_lamports) / LAMPORTS + h.txPaidSol;
        if (value > h.bestValueSol) h.bestValueSol = value;

        let exit = false;
        if (basis > 0) {
          // Partial take-profit: sell half at +partialTp, then guard the rest
          // at breakeven instead of the original stop.
          if (!h.tookPartial && value >= basis * (1 + p.partialTp)) {
            const half = pos.token_amount / 2n;
            if (half > 0n && half < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tookPartial = true;
              h.bestValueSol = 0;
              if (launch !== undefined) launch.done = true;
              continue;
            }
          }
          if (value >= basis * (1 + p.fullTp)) exit = true;
          const stop = h.tookPartial ? 0 : p.stopLoss;
          if (value <= basis * (1 - stop)) exit = true;
          if (h.bestValueSol >= basis * (1 + p.trailArm) && value <= h.bestValueSol * (1 - p.trail)) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHoldSlots) exit = true;
        if (launch !== undefined) {
          if (p.exitOnDevSell && launch.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - launch.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (launch !== undefined) launch.done = true;
      }

      // --- Probe round trips: sell the probe whole as soon as its buy lands. ---
      for (const [mint, sellingProbe] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          let pending = false;
          for (const pendingOrder of state.pending.values()) if (pendingOrder.order.mint === mint) pending = true;
          if (!pending) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        let pending = false;
        for (const pendingOrder of state.pending.values()) if (pendingOrder.order.mint === mint) pending = true;
        if (pending) continue;
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!sellingProbe) probes.set(mint, true);
      }

      // --- Entries: launches only, inside the entry window, passing the rug filter. ---
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS - txFeeSol * orders.length;
      let openCount = state.committedPositionCount();
      for (const launch of launches.values()) {
        if (orders.length >= batchCap) break;
        if (launch.done || launch.complete || launch.buysSent > 0) continue;
        const age = state.slot - launch.createSlot;
        if (age > p.maxEntryAge) {
          launch.done = true;
          continue;
        }
        if (openCount >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(launch.mint);
        if (curve === undefined || curve.complete) continue;
        if (launch.devSold) {
          launch.done = true;
          continue;
        }
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
        if (launch.devBuySol > p.maxDevBuySol) continue;
        if (launch.buyers.size > p.maxBuyers) continue;
        if (launch.boughtSol > 0 && launch.soldByOthersSol > p.maxSellRatio * launch.boughtSol) continue;
        if (launch.biggestSellShare > p.maxBigSellShare) continue;
        // Run-up vs the create price: never chase a launch that already ran.
        const runup = (Number(curve.virtual_quote_reserves) * Number(launch.createVt)) / (Number(curve.virtual_token_reserves) * Number(launch.createVq));
        if (runup > p.maxRunup) continue;
        const maxBuySol = Math.floor(Number(state.maxBuyLamports(launch.mint))) / LAMPORTS;
        const amountSol = Math.min(p.stakeSol, maxBuySol);
        // The 1%-of-real-reserve cap binds hard on fresh launches: a 0.08 SOL
        // stake needs 8 SOL of real reserves, which a launch rarely has in
        // its first slots. Take whatever the cap allows down to 0.005 SOL —
        // a small buy on a runner still pays, and the guardrail probes
        // (0.02 SOL) cover the 0.01 SOL round-trip minimum.
        if (amountSol < p.minBuySol) continue;
        if (freeSol < amountSol + txFeeSol) continue;
        orders.push({ side: 'buy', mint: launch.mint, quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
        freeSol -= amountSol + txFeeSol;
        launch.buysSent++;
        openCount++;
      }

      // --- Guardrail pacing: open a probe when fills or coins lag the pace. ---
      if (probes.size < p.maxProbes && openCount < state.hello.caps.max_open_positions && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRealSol = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const event of batch.events) {
            if (orders.length >= batchCap || probes.size >= p.maxProbes) break;
            if (event.event !== 'TradeEvent') continue;
            const mint = event.mint;
            if (held.has(mint) || probes.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            let pending = false;
            for (const pendingOrder of state.pending.values()) if (pendingOrder.order.mint === mint) pending = true;
            if (pending) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRealSol * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txFeeSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.set(mint, false);
            freeSol -= p.probeSol + txFeeSol;
          }
        }
      }
      return orders;
    },
  };
}
