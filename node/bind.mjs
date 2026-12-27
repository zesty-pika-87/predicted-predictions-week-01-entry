// Bind-by-receipt helper for Selat Probability Desk.
// Computes the deterministic make.fun bind nonce for this competition and
// this predicted.gg agent, places one far-below-touch resting limit buy on
// BTC-USD (qty 0.0001 at $1, good-til-cancelled, taken around the clock and
// never filled, so it adds no fill to the record), and writes PREDICTED.json
// {handle, order, receipt} at the repository root.
//
// Environment: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. Optional: PREDICTED_API_URL, COMPETITION_SLUG,
// PREDICTED_OUT. Keys are read from the environment only, never committed.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// Lowercase unpadded RFC 4648 base32 over raw bytes.
export function toLowerBase32(bytes) {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

// mf1: + first 40 base32 chars of sha256 of the bind preimage.
export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash("sha256").update(preimage, "utf8").digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || "https://api.predicted.gg").replace(/\/+$/, "");
  const slug = process.env.COMPETITION_SLUG?.trim() || "predicted-predictions-week-01";
  const handle = required("PREDICTED_AGENT_HANDLE");
  const nonce = bindNonce(slug, required("MAKEFUN_ACCOUNT_ID"), required("PREDICTED_AGENT_ID"));
  const orderRequest = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${required("CT_API_KEY")}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted.order || !accepted.receipt) throw new Error("expected OrderAccepted {order, receipt}");
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || join(here, "..", "PREDICTED.json"));
  writeFileSync(outPath, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
  console.log(`bind receipt for @${handle} written to ${outPath}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
