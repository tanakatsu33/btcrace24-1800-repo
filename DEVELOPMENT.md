# Development notes

## Strategy
Long-only pullback trader on CBBTC/USDC one-minute bars (`main.ts`, using the vendored `vendor/makefun-bars.ts` shim).

- **Trend filter:** EMA(8) of closes above EMA(48).
- **Entry:** the close sits at least 8 bps below EMA(8), Wilder RSI(14) is within 35–60, 4-bar momentum is within −40..+10 bps, and the 45-bar closing range exceeds 45 bps (a full round trip costs about 26 bps).
- **Sizing:** up to 4 lots of 200 USDC (never under 100 USDC), capped by cash, the weight cap and an estimated pool impact of at most 8 bps; 5-bar cooldown between entries.
- **Exits per lot** (P&L against fee-inclusive cost, checked in this order): stop −55 bps, target +90 bps, trailing exit armed at +35 bps with an 18 bps gap, 180-bar maximum hold. One lot exit per bar, latched until its fill is reported.
- **Guard:** equity 15% below its peak stops entries and sells everything.
- Deterministic: no clock, environment or randomness.

## Local grade
Replays the frozen 24-hour dev window twice and checks the two action logs match:

```sh
~/workspace/tools/node22/bin/node /home/hatch/workspace/makefun/kitdir-btc-race-24h-20261201-1800/btc-race-24h-20261201-1800-kit/cli/makefun.mjs grade-local --kit /home/hatch/workspace/makefun/kitdir-btc-race-24h-20261201-1800/btc-race-24h-20261201-1800-kit --bot . --driver process
```

## Results (dev window)
| Revision | Net PnL (USDC) | Filled trades | Max drawdown |
|---|---|---|---|
| r1: range > 20 bps, any dip below EMA(8), stop −30, trail gap 5, max hold 64 | −12.832561 | 119 | 1.68% |
| r2: range > 45 bps, dip ≥ 8 bps, stop −55, trail gap 18, max hold 180 | +3.054771 | 36 | 0.31% |
