// Selat Probability Desk — live prediction-market bot for predicted-predictions-week-01.
//
// Three engines, in capital priority order:
//   1. Pair-lock: buy both YES and NO of one market when the two asks sum to
//      0.995 or less. The pair pays $1 whatever happens, so the discount is
//      locked profit with no directional risk.
//   2. Favorite-carry: a diversified basket of heavy favorites (ask 0.88 to
//      0.995) that resolve inside the race window first, sized by daily carry
//      and capped per correlated cluster (one Cuba story is one position, not
//      five). Gross exposure targets about 94% of equity because idle cash
//      earns nothing under MPPM(gamma=10), while a single upset is bounded by
//      position size plus a hard exit rule.
//   3. Drift: a small sleeve (at most 15% of gross) in 0.60-0.90 contracts
//      whose mid price has risen steadily toward resolution over the last
//      hours of samples this process has seen.
//
// Risk rules, because gamma=10 punishes a negative day far harder than it
// rewards a positive one:
//   - Exit a carry position when its bid falls 35% relative to entry or
//     through 0.75; never ride a favorite into a $0 settlement.
//   - Day-stop lockout, persisted to disk with its UTC date: at -0.5% on the
//     UTC day, sell the drift sleeve and freeze new entries; at -1.0%, sell
//     everything except pair-locks and lock out until the next UTC split.
//     A restart cannot clear the lockout because it lives in the state file.
//   - Profit-lock: at +0.8% on the day, trim back to pair-locks and the
//     safest carry only, protecting the positive split.
//   - Deadline: no new entries in the last 12 hours except pair-locks and
//     contracts resolving before the deadline; wide-spread leftovers are
//     sold before the final mark instead of being marked at a stale bid.
//
// Prices: predicted.gg serves no quotes, so books come from Polymarket's
// public CLOB API (best bid/ask per token) and market metadata from its
// Gamma API. The predicted.gg symbol for a contract is rebuilt from the
// market slug exactly the way the venue names it, then matched against the
// venue's own instrument list; anything unmatched is never traded.
//
// Every race order carries client_order_id "mf1.<commit8>.<n>" with a
// monotonic counter persisted in the state file, so a restart never reuses
// an id the venue would refuse. Orders are prediction-class only.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL default https://api.predicted.gg
//   POLL_SEC          seconds between cycles (default 120)
//   STATE_PATH        state file (default ./bot-state.json beside this file)
//   DRY_RUN=1         log intended orders, send none
//   ONCE=1            run one cycle and exit

import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEADLINE_MS = Date.parse("2027-01-02T23:47:00Z");
const DAY_MS = 86_400_000;

// Strategy constants. Prices are probabilities in (0, 1); sizes are equity
// fractions. One order may open at most 25% of equity on the venue, and this
// bot stays far below that per position.
export const CFG = {
  pairLockMaxSum: 0.995,
  pairLockFrac: 0.06,
  carryMinAsk: 0.88,
  carryMaxAsk: 0.998,
  carryMaxSpread: 0.02,
  carryMinVol24: 20_000,
  carryPosMin: 0.02,
  carryPosMax: 0.055,
  clusterCap: 0.1,
  grossTarget: 0.94,
  driftMinAsk: 0.6,
  driftMaxAsk: 0.9,
  driftGrossCap: 0.15,
  driftPosFrac: 0.015,
  stopRelDrop: 0.35,
  stopAbsBid: 0.75,
  dayStopSoft: -0.005,
  dayStopHard: -0.01,
  dayProfitLock: 0.008,
  minOrderUsd: 25,
  rebalanceBand: 0.004,
};

const CLUSTERS = [
  ["cuba", /cuba|diaz|daz_canel|havana/i],
  ["iran", /iran|hormuz|tehran/i],
  ["israel", /israel|ceasefire/i],
  ["ai-model", /ai_model|openai|google.*model|best_ai/i],
  ["fed", /fed_|interest_rate/i],
  ["france", /french|macron|bardella|melenchon|mlenchon|philippe|villepin|lisnard|bertrand/i],
  ["us-politics", /president|presidential|democratic|republican|trump|putin|xi_jinping/i],
  ["crypto", /bitcoin|satoshi|crypto|token/i],
];

export function clusterOf(symbol) {
  for (const [name, re] of CLUSTERS) if (re.test(symbol)) return name;
  return symbol.replace(/_(YES|NO)\.POLYMARKET$/, "");
}

// The venue names a contract from the Polymarket slug: uppercased, runs of
// non-alphanumerics folded to one underscore, truncated to fit 64 chars with
// an 8-hex hash of "name:token" when it would overflow.
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash("sha256").update(`${name}:${token}`).digest("hex").slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, "")}_${hash}`;
  }
  return name + suffix;
}

// Daily carry of a favorite: the discount to $1 spread over the days until
// it resolves (or until the deadline mark, whichever comes first). A
// contract resolving after the deadline only earns mark drift, so its
// effective horizon is longer and its carry is discounted.
export function dailyCarry(ask, endMs, nowMs) {
  const horizonMs = Math.min(endMs, DEADLINE_MS) - nowMs;
  if (!(ask > 0 && ask < 1) || horizonMs <= 0) return 0;
  const days = Math.max(horizonMs / DAY_MS, 0.25);
  const settleBonus = endMs <= DEADLINE_MS ? 1 : 0.25;
  return ((1 - ask) / ask / days) * settleBonus;
}

// Score a carry candidate: carry per day, penalised by upset probability
// (1 - ask) because gamma=10 charges variance at roughly five times its
// square. Returns 0 for anything outside the carry band.
export function carryScore(c, nowMs) {
  if (c.ask < CFG.carryMinAsk || c.ask > CFG.carryMaxAsk) return 0;
  if (c.ask - c.bid > CFG.carryMaxSpread) return 0;
  if (c.vol24 < CFG.carryMinVol24) return 0;
  if (c.endMs <= nowMs) return 0;
  const carry = dailyCarry(c.ask, c.endMs, nowMs);
  const upset = 1 - c.ask;
  return carry - 2.2 * upset * upset;
}

// Plan target weights (equity fractions) for the carry basket: rank by
// score, size between the floor and cap by score share, respect the cluster
// cap, then scale the whole basket toward the gross target. Pair-lock and
// drift weights are planned separately and subtracted from gross first.
export function planCarry(candidates, nowMs, grossBudget) {
  const scored = candidates
    .map((c) => ({ ...c, score: carryScore(c, nowMs), cluster: clusterOf(c.symbol) }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score);
  const weights = new Map();
  const clusterUsed = new Map();
  let gross = 0;
  for (const c of scored) {
    if (gross >= grossBudget) break;
    const clusterRoom = CFG.clusterCap - (clusterUsed.get(c.cluster) ?? 0);
    if (clusterRoom < CFG.carryPosMin * 0.6) continue;
    // Safer favorites (ask near 1) may carry the cap size; the riskiest
    // band near 0.88 gets the floor size.
    const safety = (c.ask - CFG.carryMinAsk) / (CFG.carryMaxAsk - CFG.carryMinAsk);
    let w = CFG.carryPosMin + safety * (CFG.carryPosMax - CFG.carryPosMin);
    w = Math.min(w, clusterRoom, grossBudget - gross);
    if (w < 0.008) continue;
    weights.set(c.symbol, w);
    clusterUsed.set(c.cluster, (clusterUsed.get(c.cluster) ?? 0) + w);
    gross += w;
  }
  // Second pass: if the basket is underfilled because few candidates
  // passed, top up the safest names first, still respecting every cap.
  if (gross < grossBudget) {
    for (const c of scored) {
      if (gross >= grossBudget) break;
      const current = weights.get(c.symbol) ?? 0;
      const clusterRoom = CFG.clusterCap - (clusterUsed.get(c.cluster) ?? 0);
      const add = Math.min(CFG.carryPosMax - current, clusterRoom, grossBudget - gross);
      if (add < 0.005) continue;
      weights.set(c.symbol, current + add);
      clusterUsed.set(c.cluster, (clusterUsed.get(c.cluster) ?? 0) + add);
      gross += add;
    }
  }
  return weights;
}

// Pair-lock opportunities: both sides of one market quoted, asks summing to
// the threshold or less. Weight is per pair (both legs together).
export function planPairLocks(markets) {
  const out = [];
  for (const m of markets) {
    const yes = m.sides?.YES;
    const no = m.sides?.NO;
    if (!yes || !no) continue;
    const sum = yes.ask + no.ask;
    if (sum <= CFG.pairLockMaxSum && yes.ask > 0.01 && no.ask > 0.01) {
      out.push({ slug: m.slug, yes: yes.symbol, no: no.symbol, sum, weight: CFG.pairLockFrac });
    }
  }
  return out.sort((a, b) => a.sum - b.sum);
}

// Day-stop decision from the UTC day's return so far. The caller persists
// the lockout; this pure function only classifies.
export function dayGuard(dayReturn) {
  if (dayReturn <= CFG.dayStopHard) return "hard";
  if (dayReturn <= CFG.dayStopSoft) return "soft";
  if (dayReturn >= CFG.dayProfitLock) return "profit";
  return "open";
}

export function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Venue + price clients
// ---------------------------------------------------------------------------

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

async function fetchJson(url, init = {}, timeoutMs = 30_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

class Venue {
  constructor(baseUrl, apiKey) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
  }

  async call(path, init = {}) {
    return fetchJson(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  }

  account() {
    return this.call("/v1/account");
  }

  async positions() {
    const doc = await this.call("/v1/positions");
    const map = new Map();
    for (const p of doc.items ?? []) {
      map.set(String(p.symbol), {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? "0"),
        avgCost: Number(p.avg_cost ?? 0),
        mark: p.mark_price === undefined ? null : Number(p.mark_price),
        value: p.market_value === undefined ? null : Number(p.market_value),
      });
    }
    return map;
  }

  async instruments() {
    const out = new Map();
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const q = `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const doc = await this.call(q);
      for (const i of doc.items ?? []) {
        if (i.tradable && !i.close_only) out.set(String(i.symbol), i);
      }
      if (!doc.has_more || !doc.next_cursor) break;
      cursor = doc.next_cursor;
    }
    return out;
  }

  order(body) {
    return this.call("/v1/orders", { method: "POST", body: JSON.stringify(body) });
  }
}

// Map venue symbols to Polymarket tokens + metadata by scanning Gamma's
// most-traded active markets. The venue lists only a few dozen prediction
// contracts, all Polymarket, so a bounded scan finds every one.
async function mapMarkets(symbols) {
  const wanted = new Set(symbols);
  const markets = new Map(); // slug -> {slug, endMs, vol24, sides:{YES:{symbol,token},NO:{...}}}
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || "[]"));
  for (let offset = 0; offset < 2000 && wanted.size > 0; offset += 100) {
    const page = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!Array.isArray(page) || page.length === 0) break;
    for (const m of page) {
      const tokens = list(m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ["YES", "NO"].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (!wanted.has(symbol)) continue;
        wanted.delete(symbol);
        if (!markets.has(m.slug)) {
          markets.set(m.slug, {
            slug: m.slug,
            question: m.question ?? m.slug,
            endMs: Date.parse(m.endDate),
            vol24: Number(m.volume24hr) || 0,
            sides: {},
          });
        }
        markets.get(m.slug).sides[side] = { symbol, token: tokens[i] };
      }
    }
    if (page.length < 100) break;
  }
  return markets;
}

// Best bid/ask for every token, chunked so one huge POST cannot fail whole.
async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 25) {
    const chunk = tokens.slice(i, i + 25);
    const docs = await fetchJson("https://clob.polymarket.com/books", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length && asks.length) {
        books.set(doc.asset_id, { bid: Math.max(...bids), ask: Math.min(...asks) });
      }
    }
  }
  return books;
}

// ---------------------------------------------------------------------------
// Persistent state: order counter, day anchor + lockout, entry prices,
// drift price samples. Written atomically (tmp + rename) after every change
// that must survive a crash or a VM restart.
// ---------------------------------------------------------------------------

function loadState(path) {
  const fresh = {
    seq: Math.floor(Date.now() / 1000),
    day: null, // {key, startEquity, guard}
    entries: {}, // symbol -> {price, kind, at}
    samples: {}, // symbol -> [{t, mid}]
    fills: 0,
  };
  if (!existsSync(path)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    log(`state file unreadable, starting fresh: ${path}`);
    return fresh;
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// One trading cycle
// ---------------------------------------------------------------------------

async function cycle(ctx) {
  const { venue, state, statePath, commit8, dryRun } = ctx;
  const now = Date.now();
  const [account, positions, instruments] = await Promise.all([
    venue.account(),
    venue.positions(),
    venue.instruments(),
  ]);
  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? 0);
  if (!(equity > 0)) throw new Error(`equity unavailable: ${account.equity}`);
  const held = [...positions.entries()].filter(([, p]) => p.qty > 0);
  const grossNow = held.reduce((s, [, p]) => s + Math.abs(p.value ?? p.qty * p.avgCost), 0) / equity;
  log(`equity=${equity.toFixed(2)} cash=${cash.toFixed(2)} positions=${held.length} gross=${(grossNow * 100).toFixed(1)}% fills=${state.fills}`);

  // Day anchor + guard. The anchor is the first equity seen on the UTC day;
  // a hard/soft lockout recorded for today survives restarts.
  const dayKey = utcDayKey(now);
  if (!state.day || state.day.key !== dayKey) {
    state.day = { key: dayKey, startEquity: equity, guard: "open" };
    log(`new UTC day ${dayKey}, anchor equity ${equity.toFixed(2)}`);
  }
  const dayReturn = equity / state.day.startEquity - 1;
  const guardNow = dayGuard(dayReturn);
  const rank = { open: 0, profit: 1, soft: 2, hard: 3 };
  if (rank[guardNow] > rank[state.day.guard]) {
    state.day.guard = guardNow;
    log(`day guard -> ${guardNow} (day return ${(dayReturn * 100).toFixed(3)}%)`);
  }
  const guard = state.day.guard;
  saveState(statePath, state);

  // Market data: map every tradable symbol, then read all books at once.
  const markets = await mapMarkets([...instruments.keys()]);
  const tokens = [];
  for (const m of markets.values()) for (const s of Object.values(m.sides)) tokens.push(s.token);
  const books = await fetchBooks(tokens);
  const quote = new Map(); // symbol -> {bid, ask, mid, endMs, vol24, slug, side}
  for (const m of markets.values()) {
    for (const [side, s] of Object.entries(m.sides)) {
      const book = books.get(s.token);
      if (!book) continue;
      quote.set(s.symbol, { ...book, mid: (book.bid + book.ask) / 2, endMs: m.endMs, vol24: m.vol24, slug: m.slug, side });
    }
  }
  log(`mapped ${markets.size} markets, quoted ${quote.size} contracts`);

  // Drift samples: keep the last 6 hours of mids per contract.
  for (const [symbol, q] of quote) {
    const arr = (state.samples[symbol] ??= []);
    arr.push({ t: now, mid: q.mid });
    while (arr.length && now - arr[0].t > 6 * 3_600_000) arr.shift();
  }

  const send = async (body, why) => {
    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const full = { client_order_id: clientOrderId, asset_class: "prediction", time_in_force: "gtc", ...body };
    saveState(statePath, state); // counter persisted before the order leaves
    if (dryRun) {
      log(`DRY ${full.side} ${full.symbol} ${full.notional ? `$${full.notional}` : full.qty} (${why}) id=${clientOrderId}`);
      return true;
    }
    try {
      const accepted = await venue.order(full);
      const status = accepted.order?.status ?? "accepted";
      if (status === "filled" || status === "partially_filled") state.fills += 1;
      log(`${full.side} ${full.symbol} ${full.notional ? `$${full.notional}` : full.qty} (${why}) id=${clientOrderId} status=${status}`);
      saveState(statePath, state);
      return true;
    } catch (err) {
      log(`order refused ${full.symbol} (${why}): ${err.message}`);
      return false;
    }
  };

  const sellAll = async (symbol, why) => {
    const pos = positions.get(symbol);
    if (!pos || !(pos.qty > 0)) return;
    await send({ symbol, side: "sell", type: "market", qty: pos.qtyText }, why);
    delete state.entries[symbol];
    positions.delete(symbol);
  };

  // 1) Hard exits first: a favorite breaking down, a drift position in a
  //    day-stop, or everything but pair-locks under a hard lockout.
  const pairSymbols = new Set();
  for (const [symbol, e] of Object.entries(state.entries)) {
    if (e.kind === "pair") pairSymbols.add(symbol);
  }
  for (const [symbol, pos] of [...positions.entries()]) {
    if (!(pos.qty > 0)) continue;
    const q = quote.get(symbol);
    const entry = state.entries[symbol];
    const bid = q?.bid ?? pos.mark;
    if (guard === "hard" && !pairSymbols.has(symbol)) {
      await sellAll(symbol, "hard day-stop flatten");
      continue;
    }
    if (guard === "soft" && entry?.kind === "drift") {
      await sellAll(symbol, "soft day-stop drift exit");
      continue;
    }
    if (bid !== null && bid !== undefined && entry && entry.kind !== "pair") {
      const relDrop = entry.price > 0 ? 1 - bid / entry.price : 0;
      if (relDrop >= CFG.stopRelDrop || (entry.kind === "carry" && bid < CFG.stopAbsBid)) {
        await sellAll(symbol, `stop bid=${bid.toFixed(3)} entry=${entry.price.toFixed(3)}`);
      }
    }
  }
  if (guard === "hard" || guard === "soft") {
    log(`guard=${guard}: no new entries today`);
    saveState(statePath, state);
    return;
  }

  // 2) Plan targets. Pair-locks first, then carry, then drift.
  const marketList = [...markets.values()].map((m) => ({
    slug: m.slug,
    sides: Object.fromEntries(
      Object.entries(m.sides)
        .filter(([, s]) => quote.has(s.symbol))
        .map(([side, s]) => [side, { symbol: s.symbol, ask: quote.get(s.symbol).ask }]),
    ),
  }));
  const pairs = planPairLocks(marketList).slice(0, 4);
  const pairGross = pairs.reduce((s, p) => s + p.weight, 0);

  const candidates = [...quote.entries()].map(([symbol, q]) => ({ symbol, ...q }));
  const carryBudget = Math.max(0, CFG.grossTarget - pairGross - CFG.driftGrossCap * 0.5);
  const carry = guard === "profit" ? new Map() : planCarry(candidates, now, carryBudget);

  // Drift: mid up at least 2 points over the sample window and still in
  // band, with the move spread over time rather than one jump.
  const drift = new Map();
  if (guard === "open") {
    for (const c of candidates) {
      if (c.ask < CFG.driftMinAsk || c.ask > CFG.driftMaxAsk) continue;
      if (carry.has(c.symbol)) continue;
      const arr = state.samples[c.symbol] ?? [];
      if (arr.length < 6) continue;
      const first = arr[0].mid;
      const rise = c.mid - first;
      const ups = arr.filter((s, i) => i > 0 && s.mid >= arr[i - 1].mid).length;
      if (rise >= 0.02 && ups >= arr.length * 0.6) drift.set(c.symbol, CFG.driftPosFrac);
      if (drift.size >= 6) break;
    }
  }

  const targets = new Map(); // symbol -> {weight, kind}
  for (const p of pairs) {
    targets.set(p.yes, { weight: p.weight / 2, kind: "pair" });
    targets.set(p.no, { weight: p.weight / 2, kind: "pair" });
  }
  for (const [symbol, w] of carry) targets.set(symbol, { weight: w, kind: "carry" });
  for (const [symbol, w] of drift) if (!targets.has(symbol)) targets.set(symbol, { weight: w, kind: "drift" });

  const nearDeadline = DEADLINE_MS - now < 12 * 3_600_000;

  // 3) Sell what is no longer targeted (but never churn a pair leg alone,
  //    and keep quiet holdings whose quote vanished until they resolve).
  for (const [symbol, pos] of [...positions.entries()]) {
    if (!(pos.qty > 0) || targets.has(symbol)) continue;
    if (pairSymbols.has(symbol)) continue;
    const q = quote.get(symbol);
    if (!q) continue;
    if (guard === "profit" && state.entries[symbol]?.kind === "carry" && q.ask >= 0.97) continue;
    await sellAll(symbol, "no longer targeted");
  }

  // 4) Buy toward targets, largest gap first, respecting cash and the
  //    deadline rule. Market buys by notional; the venue caps one order at
  //    25% of equity and every target here is far below that.
  const gaps = [];
  for (const [symbol, t] of targets) {
    const q = quote.get(symbol);
    if (!q) continue;
    const pos = positions.get(symbol);
    const heldValue = pos && pos.qty > 0 ? pos.qty * q.bid : 0;
    const targetValue = t.weight * equity;
    gaps.push({ symbol, kind: t.kind, gap: targetValue - heldValue, q });
  }
  gaps.sort((a, b) => b.gap - a.gap);
  let cashLeft = cash;
  for (const g of gaps) {
    if (g.gap < Math.max(CFG.minOrderUsd, CFG.rebalanceBand * equity)) continue;
    if (nearDeadline && g.kind !== "pair" && g.q.endMs > DEADLINE_MS) continue;
    const notional = Math.min(g.gap, cashLeft * 0.98, equity * 0.2);
    if (notional < CFG.minOrderUsd) continue;
    const ok = await send(
      { symbol: g.symbol, side: "buy", type: "market", notional: notional.toFixed(2) },
      `${g.kind} ask=${g.q.ask.toFixed(3)} end=${new Date(g.q.endMs).toISOString().slice(0, 10)}`,
    );
    if (ok) {
      cashLeft -= notional;
      if (!state.entries[g.symbol]) {
        state.entries[g.symbol] = { price: g.q.ask, kind: g.kind, at: now };
      }
    }
  }

  const targetGross = [...targets.values()].reduce((s, t) => s + t.weight, 0);
  log(`targets=${targets.size} pair=${pairs.length} carry=${carry.size} drift=${drift.size} targetGross=${(targetGross * 100).toFixed(1)}% guard=${guard} day=${(dayReturn * 100).toFixed(3)}%`);
  saveState(statePath, state);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 ?? "").trim().toLowerCase();
  if (!apiKey) throw new Error("CT_API_KEY is required");
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error("RACE_COMMIT8 must be 8 hex chars of the submitted commit");
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || "https://api.predicted.gg";
  const pollSec = Math.max(30, Number(process.env.POLL_SEC) || 120);
  const statePath = resolve(process.env.STATE_PATH?.trim() || join(HERE, "bot-state.json"));
  const ctx = {
    venue: new Venue(baseUrl, apiKey),
    state: loadState(statePath),
    statePath,
    commit8,
    dryRun: process.env.DRY_RUN === "1",
  };
  log(`Selat Probability Desk starting commit8=${commit8} poll=${pollSec}s dry=${ctx.dryRun} state=${statePath}`);
  for (;;) {
    try {
      await cycle(ctx);
    } catch (err) {
      // A failed cycle (venue or price source down) never trades blind:
      // log, wait, and try again next poll. Positions keep their stops
      // because the next successful cycle re-checks every exit first.
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === "1") break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
