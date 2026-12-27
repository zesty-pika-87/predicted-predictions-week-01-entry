// Unit tests for the pure strategy functions in node/bot.mjs and the bind
// nonce in node/bind.mjs. Run with: node --test test/
import assert from "node:assert/strict";
import test from "node:test";
import {
  CFG,
  carryScore,
  clusterOf,
  contractSymbol,
  dailyCarry,
  dayGuard,
  planCarry,
  planPairLocks,
  utcDayKey,
} from "../node/bot.mjs";
import { bindNonce, toLowerBase32 } from "../node/bind.mjs";

const NOW = Date.parse("2026-12-27T06:00:00Z");
const DAY = 86_400_000;

test("contractSymbol folds a slug the way the venue names it", () => {
  assert.equal(
    contractSymbol("us-strike-on-cuba-by-december-31", "NO", "123"),
    "US_STRIKE_ON_CUBA_BY_DECEMBER_31_NO.POLYMARKET",
  );
  const long = contractSymbol("will-someone-very-unlikely-win-the-2028-democratic-presidential-nomination", "YES", "999");
  assert.ok(long.length <= 64, long);
  assert.ok(long.endsWith("_YES.POLYMARKET"));
});

test("clusterOf groups correlated stories together", () => {
  assert.equal(clusterOf("US_STRIKE_ON_CUBA_BY_DECEMBER_31_NO.POLYMARKET"), "cuba");
  assert.equal(clusterOf("WILL_THE_US_INVADE_IRAN_BEFORE_2027_NO.POLYMARKET"), "iran");
  assert.equal(clusterOf("WILL_OPENAI_HAVE_THE_BEST_AI_MODEL_AT_THE_X_YES.POLYMARKET"), "ai-model");
});

test("dailyCarry rewards a bigger discount and a sooner resolution", () => {
  const soon = dailyCarry(0.95, NOW + 4 * DAY, NOW);
  const late = dailyCarry(0.95, NOW + 60 * DAY, NOW);
  const deep = dailyCarry(0.9, NOW + 4 * DAY, NOW);
  assert.ok(soon > late);
  assert.ok(deep > soon);
  assert.equal(dailyCarry(1, NOW + DAY, NOW), 0);
});

test("carryScore rejects outside-band, wide-spread and thin contracts", () => {
  const base = { symbol: "X_YES.POLYMARKET", bid: 0.949, ask: 0.95, vol24: 100_000, endMs: NOW + 4 * DAY };
  assert.ok(carryScore(base, NOW) > 0);
  assert.equal(carryScore({ ...base, ask: 0.8, bid: 0.79 }, NOW), 0);
  assert.equal(carryScore({ ...base, ask: 0.999, bid: 0.998 }, NOW), 0);
  assert.equal(carryScore({ ...base, bid: 0.9 }, NOW), 0);
  assert.equal(carryScore({ ...base, vol24: 100 }, NOW), 0);
});

test("planCarry respects cluster caps and the gross budget", () => {
  const mk = (symbol, ask) => ({ symbol, bid: ask - 0.002, ask, vol24: 200_000, endMs: NOW + 4 * DAY });
  const candidates = [
    mk("US_STRIKE_ON_CUBA_BY_DECEMBER_31_NO.POLYMARKET", 0.93),
    mk("CUBAN_REGIME_FALLS_IN_2026_NO.POLYMARKET", 0.97),
    mk("WILL_THE_US_INVADE_CUBA_IN_2026_NO.POLYMARKET", 0.94),
    mk("WILL_THE_US_INVADE_IRAN_BEFORE_2027_NO.POLYMARKET", 0.99),
    mk("XI_JINPING_OUT_BEFORE_2027_NO.POLYMARKET", 0.99),
    mk("CLARITY_ACT_SIGNED_INTO_LAW_IN_2026_NO.POLYMARKET", 0.99),
  ];
  const weights = planCarry(candidates, NOW, 0.9);
  const gross = [...weights.values()].reduce((s, w) => s + w, 0);
  assert.ok(gross > 0.1 && gross <= 0.95, `gross ${gross}`);
  const cuba = [...weights.entries()]
    .filter(([s]) => clusterOf(s) === "cuba")
    .reduce((s, [, w]) => s + w, 0);
  assert.ok(cuba <= CFG.clusterCap + 0.001, `cuba ${cuba}`);
  for (const w of weights.values()) assert.ok(w <= CFG.carryPosMax + 0.001);
});

test("planPairLocks only takes sums at or under the threshold", () => {
  const markets = [
    { slug: "cheap", sides: { YES: { symbol: "A_YES.POLYMARKET", ask: 0.4 }, NO: { symbol: "A_NO.POLYMARKET", ask: 0.59 } } },
    { slug: "fair", sides: { YES: { symbol: "B_YES.POLYMARKET", ask: 0.5 }, NO: { symbol: "B_NO.POLYMARKET", ask: 0.51 } } },
    { slug: "half", sides: { YES: { symbol: "C_YES.POLYMARKET", ask: 0.5 } } },
  ];
  const pairs = planPairLocks(markets);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].slug, "cheap");
});

test("dayGuard classifies soft, hard and profit days", () => {
  assert.equal(dayGuard(0.001), "open");
  assert.equal(dayGuard(-0.006), "soft");
  assert.equal(dayGuard(-0.02), "hard");
  assert.equal(dayGuard(0.01), "profit");
  assert.equal(utcDayKey(NOW), "2026-12-27");
});

test("bind nonce shape and base32 alphabet", () => {
  const nonce = bindNonce("predicted-predictions-week-01", "account-1", "agt_example");
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(bindNonce("predicted-predictions-week-01", "account-1", "agt_example"), nonce);
  assert.notEqual(bindNonce("predicted-predictions-week-01", "account-1", "agt_other"), nonce);
  assert.equal(toLowerBase32(Buffer.from([0xff])), "74");
});
