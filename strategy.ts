// Selective launch sniper for the pump.fun 6h paper sprint.
//
// Idea: most new bonding curves bleed out. A launch is worth a real stake only
// when strangers are already piling in fast — real SOL reserve already between
// 10 and 30 SOL inside its first three slots — while the launch still looks
// clean: at most two distinct non-creator buyers so far, the creator's own
// buys at most 0.5 SOL, and no creator sale at all. That shape (heavy early
// demand, no insider dump) is the only one this bot bets 0.2 SOL on.
//
// Exits: bank the whole position at +25% on the mark, never hold longer than
// 30 slots, and get out at once if the creator sells. No stop loss: the stake
// is small and the hold is short, so the edge is letting the few runners pay
// for the many small losers.
//
// Guardrail probes: the competition needs round trips on at least 20 distinct
// coins, so the bot also runs tiny 0.02 SOL probe round trips on fresh
// launches, paced so the distinct-coin count reaches 25 by slot 54,000 of the
// run (about six hours in). Probes are sold at the next opportunity; they are
// insurance for the guardrail, not profit.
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
  /** Take profit: sell the whole position at this gain over cost (bps). */
  takeProfitBps: number;
  /** Max slots to hold a main position. */
  maxHoldSlots: number;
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
  reserveMinSol: 10,
  reserveMaxSol: 30,
  maxEarlyBuyers: 2,
  maxCreatorBuySol: 0.5,
  mainStakeSol: 0.2,
  takeProfitBps: 2500,
  maxHoldSlots: 30,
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

export function createStrategy(params: StrategyParams) {
  const launches = new Map<Pubkey, Launch>();
  const enteredMains = new Set<Pubkey>();
  const probed = new Set<Pubkey>();
  const mainEntrySlot = new Map<Pubkey, number>();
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

    // 1) Exits first: take profit, max hold, creator sell, probe unwind.
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const isMain = enteredMains.has(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (!isMain && !probed.has(mint)) continue;
      if (isMain) {
        const value = markValueLamports(state, mint, holding.token_amount);
        const cost = holding.cost_lamports;
        const enteredAt = mainEntrySlot.get(mint) ?? slot;
        const takeProfit = cost > 0n && value * 10_000n >= cost * BigInt(10_000 + params.takeProfitBps);
        const tooOld = slot - enteredAt >= params.maxHoldSlots;
        const creatorDumped = launches.get(mint)?.creatorSold === true;
        if (takeProfit || tooOld || creatorDumped) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1000 });
        }
      } else {
        // Probe: sell everything at the next opportunity after the buy.
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1000 });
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
      mainEntrySlot.set(mint, slot);
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 500 });
      buysPlaced += 1;
    }

    // 3) Guardrail probes: tiny round trips, paced across the run so the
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
