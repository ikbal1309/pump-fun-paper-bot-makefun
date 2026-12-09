// Pullback Rebound — deterministic paper-trading strategy for pump.fun bonding curves.
//
// Core thesis:
// Fresh pump.fun launches are dominated by sniper bundles and creator dumps, where the
// 1%-of-real-reserve order cap also forces tiny fills with heavy fixed-tx-fee drag.
// Instead, we wait for a curve to prove genuine organic demand (real SOL reserves reaching
// a high watermark), pull back sharply as early profit-takers exit, and then print a
// confirmed rebound buy with net-positive slot flow. Because real reserves are already
// deep at entry, position sizing scales naturally with reserve depth (keeping tx fees
// negligible) while tight stops, trailing exits, and stale-curve timeouts cap downside.
//
// Determinism:
// No wall clock, no Math.random, no network, and no unordered iteration. All state updates
// and order decisions follow the exact batch event and insertion-ordered Map sequence.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Minimum historical real SOL reserve peak required before watching for a pullback. */
  minPeakRealSol: number;
  /** Minimum current real SOL reserve required at entry time. */
  minRealSol: number;
  /** Maximum current real SOL reserve allowed at entry (avoid entering right at migration). */
  maxRealSol: number;
  /** Minimum fractional price drop from peak to qualify as a pullback (e.g. 0.14 = -14%). */
  minDropPct: number;
  /** Maximum fractional price drop from peak (reject deep rugs). */
  maxDropPct: number;
  /** Maximum slots elapsed since the price peak (reject dead/stale curves). */
  maxPeakAgeSlots: number;
  /** Minimum single buy size in SOL within the decision batch to confirm rebound demand. */
  minBounceBuySol: number;
  /** Maximum SOL staked per entry (always further bounded by the 1%-of-real-reserve cap). */
  maxStakeSol: number;
  /** Minimum SOL staked per entry (must stay >= 0.01 SOL to clear round-trip guardrails). */
  minStakeSol: number;
  /** Buy slippage tolerance in basis points (10000 = accept any fill). */
  buySlippageBps: number;
  /** Full take-profit threshold over net cost basis (e.g. 0.35 = +35%). */
  fullTp: number;
  /** Hard stop-loss threshold below net cost basis (e.g. 0.09 = -9%). */
  stopLoss: number;
  /** Profit level required to arm the trailing stop (e.g. 0.12 = +12%). */
  trailArm: number;
  /** Fractional pullback from peak net value that triggers the armed trailing stop. */
  trailDrop: number;
  /** Maximum slots to hold a position before forcing an exit. */
  maxHoldSlots: number;
  /** Exit if no trade occurs on the curve for this many slots. */
  staleSlots: number;
  /** Exit immediately if the token creator sells while we hold a position. */
  exitOnDevSell: boolean;
  /** Maximum concurrent main positions (bounded by harness max_open_positions). */
  maxOpenPositions: number;
  /** Guardrail pacing: target qualifying coins over paceSeconds of block time. */
  targetCoins: number;
  paceSeconds: number;
  /** Stake size for relaxed guardrail-pacing entries, in SOL (>= 0.015 SOL). */
  paceStakeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minPeakRealSol: 12,
  minRealSol: 5,
  maxRealSol: 76,
  minDropPct: 0.16,
  maxDropPct: 0.38,
  maxPeakAgeSlots: 100,
  minBounceBuySol: 1.85,
  maxStakeSol: 0.15,
  minStakeSol: 0.02,
  buySlippageBps: 1000,
  fullTp: 0.45,
  stopLoss: 0.17,
  trailArm: 0.12,
  trailDrop: 0.07,
  maxHoldSlots: 100,
  staleSlots: 40,
  exitOnDevSell: true,
  maxOpenPositions: 5,
  targetCoins: 24,
  paceSeconds: 21_600,
  paceStakeSol: 0.025,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_RATE = 0.0125;

interface CurveTracker {
  mint: Pubkey;
  creator: Pubkey | null;
  devSold: boolean;
  peakPrice: number;
  peakRealSol: number;
  peakSlot: number;
  lastTradeSlot: number;
  entered: boolean;
  complete: boolean;
}

interface BatchFlow {
  buySol: number;
  sellSol: number;
  maxBuySol: number;
  lastIsBuy: boolean;
  lastPrice: number;
  lastRealSol: number;
}

interface OpenPosition {
  openedSlot: number;
  txFeesSol: number;
  peakNetSol: number;
  devSoldAtOpen: boolean;
}

/** Net SOL received from selling `tokens` into constant-product reserves `(vq, vt)` after curve fee. */
function estimateSellProceedsSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0;
  const grossLamports = (tokens * vq) / (vt + tokens);
  return (Number(grossLamports) / LAMPORTS_PER_SOL) * (1 - CURVE_FEE_RATE);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const trackers = new Map<Pubkey, CurveTracker>();
  const openPositions = new Map<Pubkey, OpenPosition>();
  const pendingSells = new Set<Pubkey>();
  const qualifiedCoins = new Set<Pubkey>();
  const coinBoughtLamports = new Map<Pubkey, bigint>();

  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const hasPendingOrder = (state: BotState, mint: Pubkey, side?: 'buy' | 'sell'): boolean => {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && (side === undefined || p.order.side === side)) return true;
    }
    return false;
  };

  const ingestEvents = (batch: Batch): Map<Pubkey, BatchFlow> => {
    const flows = new Map<Pubkey, BatchFlow>();
    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = ev.block_time;
        if (lastBlockTime === null || ev.block_time > lastBlockTime) lastBlockTime = ev.block_time;
      }

      if (ev.event === 'CreateEvent') {
        const vq = Number(ev.virtual_quote_reserves);
        const vt = Number(ev.virtual_token_reserves);
        const price = vt > 0 ? vq / vt : 0;
        trackers.set(ev.mint, {
          mint: ev.mint,
          creator: ev.creator,
          devSold: false,
          peakPrice: price,
          peakRealSol: 0,
          peakSlot: ev.slot,
          lastTradeSlot: ev.slot,
          entered: false,
          complete: false,
        });
      } else if (ev.event === 'TradeEvent') {
        const vq = Number(ev.virtual_quote_reserves);
        const vt = Number(ev.virtual_token_reserves);
        const price = vt > 0 ? vq / vt : 0;
        const realSol = Number(ev.real_quote_reserves) / LAMPORTS_PER_SOL;
        const sol = Number(ev.sol_amount) / LAMPORTS_PER_SOL;

        let tr = trackers.get(ev.mint);
        if (tr === undefined) {
          tr = {
            mint: ev.mint,
            creator: null,
            devSold: false,
            peakPrice: price,
            peakRealSol: realSol,
            peakSlot: ev.slot,
            lastTradeSlot: ev.slot,
            entered: false,
            complete: false,
          };
          trackers.set(ev.mint, tr);
        }

        if (!ev.is_buy && tr.creator !== null && ev.user === tr.creator) {
          tr.devSold = true;
        }
        tr.lastTradeSlot = ev.slot;
        if (price > tr.peakPrice) {
          tr.peakPrice = price;
          tr.peakRealSol = realSol;
          tr.peakSlot = ev.slot;
        } else if (realSol > tr.peakRealSol) {
          tr.peakRealSol = realSol;
        }

        let flow = flows.get(ev.mint);
        if (flow === undefined) {
          flow = { buySol: 0, sellSol: 0, maxBuySol: 0, lastIsBuy: false, lastPrice: price, lastRealSol: realSol };
          flows.set(ev.mint, flow);
        }
        if (ev.is_buy) {
          flow.buySol += sol;
          if (sol > flow.maxBuySol) flow.maxBuySol = sol;
        } else {
          flow.sellSol += sol;
        }
        flow.lastIsBuy = ev.is_buy;
        flow.lastPrice = price;
        flow.lastRealSol = realSol;
      } else {
        const tr = trackers.get(ev.mint);
        if (tr !== undefined) {
          tr.complete = true;
          tr.entered = true;
        }
      }
    }
    return flows;
  };

  const reconcileFills = (state: BotState, batch: Batch): void => {
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) {
        openPositions.delete(fill.mint);
        pendingSells.delete(fill.mint);
        continue;
      }
      if (fill.side === 'buy' && fill.status === 'filled') {
        const bought = (coinBoughtLamports.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports);
        coinBoughtLamports.set(fill.mint, bought);
        if (bought >= 10_000_000n) qualifiedCoins.add(fill.mint);

        if (!openPositions.has(fill.mint)) {
          const tr = trackers.get(fill.mint);
          openPositions.set(fill.mint, {
            openedSlot: fill.slot,
            txFeesSol: Number(fill.tx_fee_lamports) / LAMPORTS_PER_SOL,
            peakNetSol: 0,
            devSoldAtOpen: tr?.devSold ?? false,
          });
        } else {
          openPositions.get(fill.mint)!.txFeesSol += Number(fill.tx_fee_lamports) / LAMPORTS_PER_SOL;
        }
      } else if (fill.status !== 'rejected') {
        const pos = openPositions.get(fill.mint);
        if (pos !== undefined) pos.txFeesSol += Number(fill.tx_fee_lamports) / LAMPORTS_PER_SOL;
      }
    }

    for (const mint of [...pendingSells]) {
      if (!hasPendingOrder(state, mint, 'sell')) pendingSells.delete(mint);
    }
    for (const mint of [...openPositions.keys()]) {
      if (!state.positions.has(mint) && !pendingSells.has(mint) && !hasPendingOrder(state, mint, 'buy')) {
        openPositions.delete(mint);
      }
    }
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const flows = ingestEvents(batch);
      reconcileFills(state, batch);

      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const maxPosCap = Math.min(params.maxOpenPositions, state.hello.caps.max_open_positions);
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
      const markByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // 1. Evaluate exits on all open positions first.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= batchCap) break;
        if (pendingSells.has(mint)) continue;

        let pos = openPositions.get(mint);
        if (pos === undefined) {
          const tr = trackers.get(mint);
          pos = { openedSlot: state.slot, txFeesSol: txFeeSol, peakNetSol: 0, devSoldAtOpen: tr?.devSold ?? false };
          openPositions.set(mint, pos);
        }

        const mark = markByMint.get(mint);
        const curve = state.curves.get(mint);
        if (mark === undefined && curve === undefined) continue;

        const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve!.virtual_quote_reserves;
        const vt = mark ? BigInt(mark.virtual_token_reserves) : curve!.virtual_token_reserves;
        const netValueSol = estimateSellProceedsSol(holding.token_amount, vq, vt) - txFeeSol;
        const costBasisSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL + pos.txFeesSol;
        if (netValueSol > pos.peakNetSol) pos.peakNetSol = netValueSol;

        let shouldExit = false;
        if (costBasisSol > 0) {
          if (netValueSol >= costBasisSol * (1 + params.fullTp)) shouldExit = true;
          if (netValueSol <= costBasisSol * (1 - params.stopLoss)) shouldExit = true;
          if (
            pos.peakNetSol >= costBasisSol * (1 + params.trailArm) &&
            netValueSol <= pos.peakNetSol * (1 - params.trailDrop)
          ) {
            shouldExit = true;
          }
        }
        if (state.slot - pos.openedSlot >= params.maxHoldSlots) shouldExit = true;

        const tr = trackers.get(mint);
        if (tr !== undefined) {
          if (state.slot - tr.lastTradeSlot >= params.staleSlots) shouldExit = true;
          if (params.exitOnDevSell && tr.devSold && !pos.devSoldAtOpen) shouldExit = true;
        }

        if (!shouldExit) continue;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        pendingSells.add(mint);
      }

      // 2. Evaluate new pullback rebound entries on curves active in this batch.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL - txFeeSol * orders.length;
      let committed = state.committedPositionCount();

      let behindPace = false;
      if (params.targetCoins > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const elapsedFrac = Math.min(1, (lastBlockTime - firstBlockTime) / params.paceSeconds);
        behindPace = qualifiedCoins.size < Math.ceil(params.targetCoins * elapsedFrac);
      }

      for (const [mint, flow] of flows) {
        if (orders.length >= batchCap || committed >= maxPosCap) break;

        const tr = trackers.get(mint);
        if (tr === undefined || tr.entered || tr.complete) continue;
        if (state.positions.has(mint) || openPositions.has(mint) || hasPendingOrder(state, mint)) continue;

        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;

        if (tr.peakPrice <= 0 || flow.lastPrice <= 0) continue;
        const dropFrac = 1 - flow.lastPrice / tr.peakPrice;
        const peakAge = state.slot - tr.peakSlot;
        const realSol = flow.lastRealSol;

        // Primary high-conviction pullback rebound signal.
        const isPrimary =
          tr.peakRealSol >= params.minPeakRealSol &&
          realSol >= params.minRealSol &&
          realSol <= params.maxRealSol &&
          dropFrac >= params.minDropPct &&
          dropFrac <= params.maxDropPct &&
          peakAge <= params.maxPeakAgeSlots &&
          flow.maxBuySol >= params.minBounceBuySol &&
          flow.buySol > flow.sellSol &&
          flow.lastIsBuy;

        // Guardrail-pacing fallback: relaxed pullback criteria with a small stake when behind pace.
        const isPacing =
          !isPrimary &&
          behindPace &&
          tr.peakRealSol >= params.minPeakRealSol * 0.6 &&
          realSol >= Math.max(3, params.minRealSol * 0.5) &&
          realSol <= params.maxRealSol &&
          dropFrac >= params.minDropPct * 0.7 &&
          dropFrac <= params.maxDropPct * 1.15 &&
          peakAge <= params.maxPeakAgeSlots * 1.5 &&
          flow.maxBuySol >= params.minBounceBuySol * 0.5 &&
          flow.buySol > flow.sellSol &&
          flow.lastIsBuy;

        if (!isPrimary && !isPacing) continue;

        const maxAllowedSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        const targetStake = isPrimary ? params.maxStakeSol : params.paceStakeSol;
        const stakeSol = Math.min(targetStake, maxAllowedSol);
        if (stakeSol < params.minStakeSol) continue;
        if (freeSol < stakeSol + txFeeSol) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(stakeSol * LAMPORTS_PER_SOL)),
          max_slippage_bps: params.buySlippageBps,
        });
        tr.entered = true;
        freeSol -= stakeSol + txFeeSol;
        committed++;
      }

      return orders;
    },
  };
}
