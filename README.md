# Arca Crypto Momentum

Live paper-trading bot for the predicted.gg crypto race on make.fun
(`predicted-crypto-race-02`), scored by annualized MPPM(gamma=10) over two
UTC calendar-day splits. Paid places require MPPM > 0 — beat cash par.

Bounty: https://make.fun/bounty/predicted-crypto-race-02

## Strategy

MPPM at gamma=10 punishes variance far more than it rewards raw return, and
for a fresh agent one of the two splits is already fixed at par — so the
race is won by banking a small, clean profit in the live split and refusing
to give it back:

1. **Relative-strength rotation** over the 28-coin predicted.gg crypto
   universe (Kraken spot, long-only). Coins are ranked by vol-normalized
   momentum (15m/1h/4h); only coins in a confirmed short uptrend (price and
   fast EMA above the slow EMA, 1h return positive) are held, at most three
   at a time. In a broad downtrend the bot holds mostly cash — cash scores
   exactly par, and par beats a bleeding book.
2. **Gamma-aware sizing**: total exposure capped at 30% of equity,
   inverse-volatility weighted so one jumpy alt cannot dominate the split,
   and halved when BTC's own 1h return is deeply negative.
3. **Fee-aware rebalance**: every tick reads the cumulative fees charged by
   the venue (`fees_total` from `/v1/account`), logs them, and raises the
   minimum rebalance delta to `max($200, 0.2% of equity, 2x cumulative
   fees)`. The more fees have already been paid, the bigger a position
   change must be before another round trip is worth it — churn must never
   burn the split. Full risk exits (profit lock, drawdown stop, flattening
   into the close) are exempt and always sell in full.
4. **Optimal stopping against the field**: at +0.15% split profit exposure
   is cut to a 2% stub; near the lock level the cap is already trimmed; a
   give-back guard flattens if half the peak profit evaporates; a -0.35%
   drawdown stop flattens everything with a cooldown. The book is flattened
   into the close whenever profit is banked.
5. **Fill gate**: fresh entries are split into two tranches and a tiny BTC
   round-trip heartbeat near the end guarantees >=10 window fills if the
   tape stayed quiet, with every order tagged `mf1.<commit8>.<n>` from a
   persisted monotonic counter.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file for the fresh predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22+, stdlib only). Kraken public OHLC
  for signals, predicted.gg HTTP API for execution.
- `node/bind.mjs` — computes the deterministic bind nonce and places the
  far-below-touch resting bind order.

## Run

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> \
RACE_END_ISO=2026-12-22T21:15:00Z node node/bot.mjs
```

The API key is read from the environment only and is never committed.
`DRY_RUN=1 ONCE=1` prints one decision cycle — equity, profit, cumulative
fees, the fee-aware minimum delta, ranked coins, exposure cap and picks —
without placing any orders.

## License

MIT — see `LICENSE`.

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/banken07/arca-crypto-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/banken07/arca-crypto-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
