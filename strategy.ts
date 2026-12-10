// Selective launch sniper with a pyramid for the pump.fun 6h paper sprint.
//
// Entry is the same selective filter as the plain sniper: a launch is worth
// a real stake only when strangers are already piling in fast — real SOL
// reserve already between 8 and 25 SOL inside its first three slots — while
// the launch still looks clean: at most two distinct non-creator buyers so
// far, the creator's own buys at most 0.5 SOL, and no creator sale at all.
//
// The difference is what happens after entry. A plain sniper banks everything
// at +25% and walks away; this one pyramids the winners instead:
//   - at +25% it banks half the position and lets the rest run;
//   - at +50% it banks half of what is left, keeping a runner;
//   - while the position is still in profit (mark at least +10% over cost)
//     and the mark has dipped at least 8% from its peak, it adds another
//     0.2 SOL stake (at most two adds per coin), buying the pullback inside
//     an uptrend instead of chasing the top.
// A position is closed in full after 60 slots or at once if the creator
// sells. No stop loss: the stake is small and the hold is short, so the few
// runners pay for the many small losers.
//
// Guardrail probes: the competition needs round trips on at least 20 distinct
// coins, so the bot also runs tiny probe round trips of up to 0.02 SOL on
// fresh launches, sold at the next opportunity, paced so the distinct-coin
// count reaches 25 by slot 54,000 of the run (about six hours in). Each probe
// is sized to the 1%-of-real-reserve cap and never below the 0.01 SOL
// guardrail minimum. Probes are insurance for the guardrail, not profit.
//
// Everything is deterministic: decisions use only the slot number and the
// events the harness delivered. No clock, no environment, no randomness.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

const SOL = 1_000_000_000n;

export interface StrategyParams {
  /** Main entry: real SOL reserve must be inside this band (SOL). */
  reserveMinSol: number;
  reserveMaxSol: number;
  /** Main entry: at most this many distinct non-creator buyers so far. */
  maxEarlyBuyers: number;
  /** Main entry: creator's own buys must total at most this (SOL). */
  maxCreatorBuySol: number;
  /** Main stake per main entry (SOL). */
  mainStakeSol: number;
  /** First bank: sell half the position at this gain over cost (bps). */
  takeProfitBps: number;
  /** Second bank: sell half of the remainder at this gain over cost (bps). */
  secondBankBps: number;
  /** Max slots to hold a main position. */
  maxHoldSlots: number;
  /** Stake per pyramid add (SOL). */
  addStakeSol: number;
  /** At most this many adds per main position. */
  maxAdds: number;
  /** A dip add needs the mark at least this far above cost (bps). */
  minAddProfitBps: number;
  /** A dip add needs the mark at least this far below its peak (bps). */
  dipBps: number;
  /** Probe stake per probe round trip (SOL). */
  probeStakeSol: number;
  /** Distinct coins the probes should reach by the end of the pace window. */
  probeTargetCoins: number;
  /** Slots over which the probes are spread. */
  probePaceSlots: number;
  /** Entry window: a launch counts as fresh for this many slots after first sight. */
  entryWindowSlots: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  reserveMinSol: 8,
  reserveMaxSol: 25,
  maxEarlyBuyers: 2,
  maxCreatorBuySol: 0.5,
  mainStakeSol: 0.2,
  takeProfitBps: 2500,
  secondBankBps: 5000,
  maxHoldSlots: 60,
  addStakeSol: 0.2,
  maxAdds: 2,
  minAddProfitBps: 11000,
  dipBps: 800,
  probeStakeSol: 0.02,
  probeTargetCoins: 25,
  probePaceSlots: 54000,
  entryWindowSlots: 2,
};

interface Launch {
  mint: Pubkey;
  creator: Pubkey;
  firstSlot: number;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
}

interface MainState {
  entrySlot: number;
  /** Highest mark-to-cost ratio seen, in bps (10000 = break-even). */
  peakBps: number;
  adds: number;
  /** 0 = nothing banked, 1 = half banked at +25%, 2 = half of rest banked at +50%. */
  stage: number;
}

export function createStrategy(params: StrategyParams) {
  const launches = new Map<Pubkey, Launch>();
  const enteredMains = new Set<Pubkey>();
  const probed = new Set<Pubkey>();
  const mainState = new Map<Pubkey, MainState>();
  let runStartSlot = -1;
  let probesStarted = 0;

  function ledgerFor(state: BotState, mint: Pubkey, slot: number, creator: Pubkey): Launch {
    let launch = launches.get(mint);
    if (launch === undefined) {
      launch = {
        mint,
        creator,
        firstSlot: slot,
        creatorBuyLamports: 0n,
        creatorSold: false,
        buyers: new Set(),
      };
      launches.set(mint, launch);
    }
    return launch;
  }

  function markValueLamports(state: BotState, mint: Pubkey, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0n;
    if (curve.virtual_token_reserves <= 0n) return 0n;
    return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (runStartSlot < 0) runStartSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();

    // Fold this batch's events into the per-launch ledger first, so the
    // entry filter sees the very trades that just printed.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        ledgerFor(state, event.mint, slot, event.creator);
      } else if (event.event === 'TradeEvent') {
        const launch = ledgerFor(state, event.mint, slot, event.creator);
        if (event.is_buy) {
          if (event.user === event.creator) {
            launch.creatorBuyLamports += BigInt(event.sol_amount);
          } else {
            launch.buyers.add(event.user);
          }
        } else if (event.user === event.creator) {
          launch.creatorSold = true;
        }
      }
    }

    // Mints with an order already in flight: never double-order them.
    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuy.add(pending.order.mint);
      else pendingSell.add(pending.order.mint);
    }
    // Mints this batch already sold (so an add never chases its own bank).
    const soldThisBatch = new Set<Pubkey>();

    // 1) Exits first: staged banks, max hold, creator sell, probe unwind.
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const isMain = enteredMains.has(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (!isMain && !probed.has(mint)) continue;
      if (isMain) {
        const st = mainState.get(mint);
        if (st === undefined) continue;
        const value = markValueLamports(state, mint, holding.token_amount);
        const cost = holding.cost_lamports;
        if (cost <= 0n) continue;
        const ratioBps = Number((value * 10_000n) / cost);
        if (ratioBps > st.peakBps) st.peakBps = ratioBps;
        const tooOld = slot - st.entrySlot >= params.maxHoldSlots;
        const creatorDumped = launches.get(mint)?.creatorSold === true;
        if (tooOld || creatorDumped) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1000 });
          soldThisBatch.add(mint);
        } else if (st.stage === 0 && ratioBps >= 10_000 + params.takeProfitBps) {
          const half = holding.token_amount / 2n;
          if (half > 0n) {
            st.stage = 1;
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 1000 });
            soldThisBatch.add(mint);
          }
        } else if (st.stage === 1 && ratioBps >= 10_000 + params.secondBankBps) {
          const half = holding.token_amount / 2n;
          if (half > 0n) {
            st.stage = 2;
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 1000 });
            soldThisBatch.add(mint);
          }
        }
      } else {
        // Probe: sell everything at the next opportunity after the buy.
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1000 });
        soldThisBatch.add(mint);
      }
    }

    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots <= 0) return orders.slice(0, state.hello.caps.max_orders_per_batch);

    // 2) Main entries: fresh launches whose early demand is heavy and clean.
    const reserveMin = BigInt(Math.round(params.reserveMinSol * 1e9));
    const reserveMax = BigInt(Math.round(params.reserveMaxSol * 1e9));
    const creatorBuyMax = BigInt(Math.round(params.maxCreatorBuySol * 1e9));
    const mainStake = BigInt(Math.round(params.mainStakeSol * 1e9));
    let buysPlaced = 0;
    for (const [mint, launch] of launches) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (buysPlaced >= openSlots) break;
      if (enteredMains.has(mint) || probed.has(mint)) continue;
      if (pendingBuy.has(mint) || state.positions.has(mint)) continue;
      if (slot - launch.firstSlot > params.entryWindowSlots) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < reserveMin || reserve > reserveMax) continue;
      if (launch.buyers.size > params.maxEarlyBuyers) continue;
      if (launch.creatorBuyLamports > creatorBuyMax) continue;
      if (launch.creatorSold) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = mainStake < cap ? mainStake : cap;
      if (stake <= 0n) continue;
      if (state.freeCashLamports() < stake + txFee) continue;
      enteredMains.add(mint);
      mainState.set(mint, { entrySlot: slot, peakBps: 10_000, adds: 0, stage: 0 });
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 500 });
      buysPlaced += 1;
    }

    // 3) Pyramid adds: buy the pullback while a winner is still in profit.
    // An add never opens a new position slot, so it runs even when the book
    // is full; it only needs free cash.
    const addStake = BigInt(Math.round(params.addStakeSol * 1e9));
    for (const [mint, holding] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (!enteredMains.has(mint)) continue;
      if (pendingBuy.has(mint) || pendingSell.has(mint) || soldThisBatch.has(mint)) continue;
      const st = mainState.get(mint);
      if (st === undefined || st.adds >= params.maxAdds) continue;
      if (slot - st.entrySlot >= params.maxHoldSlots) continue;
      if (launches.get(mint)?.creatorSold === true) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = markValueLamports(state, mint, holding.token_amount);
      const cost = holding.cost_lamports;
      if (cost <= 0n) continue;
      const ratioBps = Number((value * 10_000n) / cost);
      if (ratioBps < params.minAddProfitBps) continue;
      if (ratioBps > st.peakBps) st.peakBps = ratioBps;
      // Dipped at least dipBps below the peak: buy the pullback.
      if (ratioBps > st.peakBps - params.dipBps) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = addStake < cap ? addStake : cap;
      if (stake < 50_000_000n) continue;
      if (state.freeCashLamports() < stake + txFee) continue;
      st.adds += 1;
      st.peakBps = ratioBps;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 500 });
    }

    // 4) Guardrail probes: tiny round trips, paced across the run so the
    // distinct-coin count reaches the target by the end of the pace window.
    const elapsed = Math.max(0, slot - runStartSlot);
    // Pace the probes evenly across the window and never past the target:
    // without the cap the target keeps growing with the slot number and the
    // bot would probe every launch it sees, bleeding fees on each round trip.
    const expectedProbes = Math.min(
      params.probeTargetCoins,
      Math.floor((params.probeTargetCoins * elapsed) / params.probePaceSlots),
    );
    const probeStake = BigInt(Math.round(params.probeStakeSol * 1e9));
    if (probesStarted < expectedProbes && buysPlaced < openSlots) {
      for (const [mint, launch] of launches) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (probesStarted >= expectedProbes) break;
        if (enteredMains.has(mint) || probed.has(mint)) continue;
        if (pendingBuy.has(mint) || state.positions.has(mint)) continue;
        if (slot - launch.firstSlot > 20) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        // Size the probe to the 1%-of-reserve cap: a flat 0.02 SOL buy on a
        // launch holding under 2 SOL of real reserve is rejected outright
        // (max_order_size), burning the probe slot without a round trip.
        // Keep the round trip at or above the 0.01 SOL guardrail minimum.
        const cap = state.maxBuyLamports(mint);
        const stake = probeStake < cap ? probeStake : cap;
        if (stake < 10_000_000n) continue;
        if (state.freeCashLamports() < stake + txFee) continue;
        probed.add(mint);
        probesStarted += 1;
        orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 500 });
        break;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  return { onBatch };
}
