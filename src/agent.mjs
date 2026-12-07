// Reference buyer agent: discovers prices from the 402 challenge, enforces a
// per-call budget, signs the EIP-3009 authorization, and retries with payment.
//
// Usage:
//   BUYER_PRIVATE_KEY=0x... node src/agent.mjs gas
//   BUYER_PRIVATE_KEY=0x... node src/agent.mjs balance 0xYourAddress
//   BUYER_PRIVATE_KEY=0x... node src/agent.mjs block 12345678
// Env: AGENT_BASE_URL (default http://127.0.0.1:4020), MAX_PRICE_USDC (default 0.01),
//      NETWORK (celo | celo-sepolia, must match the server's network for signing)

import { privateKeyToAccount } from "viem/accounts";
import { getNetwork, b64encode, b64decode, transferWithAuthorizationTypedData } from "./x402.mjs";

const BASE = process.env.AGENT_BASE_URL || "http://127.0.0.1:4020";
const MAX_PRICE = Number(process.env.MAX_PRICE_USDC || "0.01");
const cfg = getNetwork(process.env.NETWORK || "celo");

const pk = process.env.BUYER_PRIVATE_KEY;
if (!pk) {
  console.error("Set BUYER_PRIVATE_KEY to a throwaway key holding a little USDC on Celo.");
  process.exit(1);
}
const account = privateKeyToAccount(pk);

const [cmd, arg] = process.argv.slice(2);
const paths = {
  gas: "/api/celo/gas",
  balance: `/api/celo/balance/${arg || account.address}`,
  block: `/api/celo/block/${arg || "latest"}`,
};
const path = paths[cmd];
if (!path || (cmd === "block" && arg === "latest")) {
  console.error("Usage: node src/agent.mjs <gas|balance [address]|block <number>>");
  process.exit(1);
}

function randomNonce() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return "0x" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 1) Unpaid call -> expect 402 with machine-readable terms.
const first = await fetch(`${BASE}${path}`);
if (first.status !== 402) {
  console.error(`Expected 402, got ${first.status}:`, await first.text());
  process.exit(1);
}
const required = b64decode(first.headers.get("PAYMENT-REQUIRED"));
console.log(`402 received. Resource: ${required.resource.description}`);

// 2) Pick an offer this agent can pay, enforce the budget guardrail.
const prefer = (process.env.PREFER_ASSET || "").toLowerCase();
const offers = required.accepts.filter((a) => a.network === cfg.network && a.scheme === "exact");
const offer = offers.find((a) => prefer && a.asset.toLowerCase() === prefer) || offers[0];
if (!offer) { console.error("No payable offer for", cfg.network); process.exit(1); }
const priceUsdc = Number(offer.amount) / 1e6;
console.log(`Offer: ${priceUsdc} USDC (asset ${offer.asset}) -> payTo ${offer.payTo}`);
if (priceUsdc > MAX_PRICE) {
  console.error(`Price ${priceUsdc} exceeds agent budget cap ${MAX_PRICE} USDC. Refusing to pay.`);
  process.exit(2);
}

// 3) Sign the EIP-3009 authorization (off-chain, no gas needed).
const now = Math.floor(Date.now() / 1000);
const authorization = {
  from: account.address,
  to: offer.payTo,
  value: offer.amount,
  validAfter: String(now - 60),
  validBefore: String(now + offer.maxTimeoutSeconds),
  nonce: randomNonce(),
};
const signature = await account.signTypedData(transferWithAuthorizationTypedData(cfg, offer, authorization));
const payload = {
  x402Version: 2,
  resource: required.resource,
  accepted: offer,
  payload: { signature, authorization },
};
// Echo declared extensions (e.g. builder-code attribution) back to the seller.
if (required.extensions) payload.extensions = required.extensions;

// 4) Retry with payment; the server verifies, runs, settles, and returns a receipt.
const paid = await fetch(`${BASE}${path}`, { headers: { "PAYMENT-SIGNATURE": b64encode(payload) } });
const body = await paid.json().catch(() => ({}));
if (paid.status !== 200) {
  console.error(`Paid call failed (${paid.status}):`, JSON.stringify(body));
  process.exit(1);
}
const receiptHeader = paid.headers.get("PAYMENT-RESPONSE");
const receipt = receiptHeader ? b64decode(receiptHeader) : body.payment;
console.log("Paid call succeeded. Data:");
console.log(JSON.stringify(body.data, null, 2));
console.log("Settlement receipt:", JSON.stringify(receipt));
if (receipt?.transaction && !receipt.mocked) {
  console.log(`Explorer: https://celoscan.io/tx/${receipt.transaction}`);
}
