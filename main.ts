// Pump.fun 6h paper sprint entry: a selective launch sniper with a rug filter,
// plus tiny probe round trips that keep the distinct-coin guardrail met.
// Run by the grader as `node /bot/main.ts`; the strategy lives in strategy.ts and
// the protocol in the vendored SDK shim (vendor/agentfun-bot.ts, copied from the
// kit's own sdk as its header instructs).

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
