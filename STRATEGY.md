# Strategy: confirmed vertical, limit entry, ride the tail

## Edge (Rule 0)

Pump.fun bonding-curve returns after a coin proves demand are violently
right-skewed: the median coin that reaches 10 SOL of real reserve is down
double-digit pct an hour later, while the mean is strongly positive because
a few coins run 5–50x in minutes. Two naive ways to harvest that lose:
buying every new coin pays ~2.5% round-trip fees to hold median losers, and
sniping the first candle fights 2-slot latency against faster bots. This
bot instead (1) waits for confirmation across many candles — price +50%
over ~75 slots, ≥3 distinct buyers, recent buy volume ≥2× recent sell
volume, price within 10% of its peak, ≥5 SOL real reserve so the
1%-of-reserve cap allows a meaningful stake; (2) enters limit-style —
`max_slippage_bps = 50` fills only if the price did not run during latency,
rejections retry for 300 slots, so entries land on flat/dip prints rather
than chasing; (3) holds for the tail — sell all at +100%, cut at −7% (tight
stops beat wide ones: broken verticals gap down), no trailing stop
(trailing sold the tail on noise in dev), 750-slot time stop. What kills
it: a final window where verticals reliably reverse before confirmation.

## Validation (dev window, kit grade-local, process driver)

- Net PnL **+1.306 SOL** on 10 SOL capital, 104 coins / 104 round trips,
  win rate 19.2%, max drawdown 6.5%, guardrails met.
- At 2× fees: **+0.746 SOL** (still profitable).
- Top 3 coins made 31% of gains; without them net PnL is +0.14 SOL.
- Offline faithful simulator (2-slot latency fills, curve math, fees, own
  impact; replica of an earlier version scored −0.60 vs grade-local −0.46):
  final parameters +1.20 SOL dev, split-half +0.11 / +1.10 SOL, 1.5× fees
  +1.08, 2× fees +0.66; 6-hour quarter slices −0.16 / +0.28 / +0.54 /
  +0.48 SOL with 20–33 coins each (guardrail ≥20).
- Parameter plateau (simulator): momentum threshold 40–75%, stop 5–10%,
  take-profit 75–150%, hold 500–1000 slots, buy slippage 0–200 bps all stay
  profitable on the full dev window; chosen values sit mid-plateau, not at
  a grid argmax. ~110 simulator configurations were tried in total, so the
  dev number is selection-inflated; expect the final window to keep only
  part of it.

## Guardrail handling

The final window is ~100k slots and needs round trips on ≥20 coins. If
pace falls behind (elapsed >50k slots and <12 coins traded, or >75k and
<19), the momentum bar lowers (35%, then 20%) with stakes capped at
0.05 / 0.03 SOL, so guardrail entries cannot sink the signal's PnL.

Deterministic: pure function of the hello/batch/orders/slot stream; no
clock, randomness, network, or files. `vendor/makefun-bot.ts` is the kit
SDK shim, vendored unchanged.

Kit stress (`grade-local --stress 20`, block surrogates splicing other
coins' flow): median −1.13 SOL, p10 −2.80, p90 −0.24, 18 of 20 copies lost
money, dev score above all 20. That is the honest caveat: much of the dev
PnL leans on these particular coins' continuations, which block splicing
destroys by construction. The final window is real flow, not a surrogate,
but expect far less than the dev number.
