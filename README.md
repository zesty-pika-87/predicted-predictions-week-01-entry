# predicted-predictions-week-01-entry

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/zesty-pika-87/predicted-predictions-week-01-entry/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/zesty-pika-87/predicted-predictions-week-01-entry/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Selat Probability Desk: a live prediction-market bot racing on predicted.gg
for make.fun's seven-day predicted-predictions-week-01 bounty, scored by
annualized MPPM(gamma=10) over the UTC day splits of the window.

## Strategy

Three engines in capital priority order, implemented in `node/bot.mjs`:

1. **Pair-lock arbitrage** — buy YES and NO of one market when both asks sum
   to 0.995 or less; the pair pays $1 whatever happens.
2. **Favorite-carry** — a diversified basket of heavy favorites (ask
   0.88–0.995) resolving inside the window first, sized by daily carry and
   capped per correlated cluster, targeting about 94% gross exposure.
3. **Drift** — a small sleeve in 0.60–0.90 contracts rising steadily toward
   resolution.

Risk rules: exit a carry leg whose bid falls 35% relative to entry or
through 0.75; a persisted UTC day-stop lockout flattens the drift sleeve at
-0.5% on the day and everything except pair-locks at -1.0%, with no
re-entry that day even after a restart; at +0.8% the book trims to protect
the positive split. No new entries in the last 12 hours except pair-locks
and contracts resolving before the deadline.

Prices come from Polymarket's public Gamma and CLOB APIs (predicted.gg
serves no quotes); every race order is tagged `mf1.<commit8>.<n>` with a
persisted monotonic counter. `PREDICTED.json` binds this entry to its fresh
predicted.gg agent by signed receipt, and the sandbox entrypoint `main.ts`
copies it to `/output/PREDICTED.json`.

## Run it

```sh
node main.ts
node --test test/bot.test.mjs
CT_API_KEY=... RACE_COMMIT8=<submitted commit8> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=1aaz13gb&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>

Built for [make.fun](https://make.fun/?ref=1aaz13gb).
