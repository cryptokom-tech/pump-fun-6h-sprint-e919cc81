# Strategy — Selective launch sniper (pump.fun 6h paper sprint)

## The bet in one paragraph

Most new pump.fun curves bleed out. The only launches worth a real stake are
the ones where strangers are already piling in fast: real SOL reserve already
between 8 and 25 SOL inside the launch's first three slots, with at most two
distinct non-creator buyers so far, the creator's own buys at most 0.5 SOL,
and no creator sale at all. Heavy early demand plus a clean launch is the
signal; everything else is noise the bot does not pay for.

## Rules

- **Entry (main):** 0.2 SOL, once per mint, only while the mint is at most 2
  slots past its first sight and its real SOL reserve sits in 8–25 SOL,
  with ≤ 2 distinct non-creator buyers, creator buys ≤ 0.5 SOL, no creator
  sale. The stake is also capped at 1% of the mint's real reserve (the
  harness cap), and the bot never holds more than 5 open positions.
- **Exit (main):** sell the whole position at +25% on the mark versus cost,
  or after 30 slots, or immediately if the creator sells. No stop loss: the
  stake is small and the hold is short, so the few runners pay for the many
  small losers.
- **Probes (guardrail):** the competition needs round trips of at least
  0.01 SOL on at least 20 distinct coins, so the bot also runs probe round
  trips of up to 0.02 SOL on fresh launches, sold at the next opportunity,
  paced so the distinct-coin count reaches 25 by slot 54,000 of the run
  (about six hours in). Each probe is sized to the 1%-of-real-reserve cap
  and never below the 0.01 SOL guardrail minimum, so a small launch is
  probed with a smaller stake instead of being rejected outright. Probes
  are insurance for the guardrail, not profit.
- **Costs:** each order pays the harness tx fee plus ~1.25% curve fees;
  a probe round trip costs roughly 0.0007 SOL, so 25 probes cost under
  0.02 SOL in total.

## Honest limits

- The dev window is one frozen sample of chain data. The final window is
  six fresh hours of new coins, so a good dev score is a lottery ticket
  with a positive shape, not a forecast.
- The score leans on winners: a handful of +25% exits carry the PnL while
  most mains lose their stake minus the exit value. Looser filters were
  measured worse on this same data — every launch looks tempting, almost
  none pay.
- Deterministic: decisions use only slot numbers and delivered events.
  No clock, no environment, no randomness.

## Files

- `main.ts` — entrypoint: wires the strategy into the vendored SDK shim.
- `strategy.ts` — the strategy (this document describes it).
- `vendor/agentfun-bot.ts` — the kit's own SDK shim, copied as its header
  instructs; it owns the wire protocol and is not part of the authored code.
