// Mainnet x402 payment run: boots the local server in facilitator mode on
// Celo mainnet, pays /api/celo/gas ($0.001) from the agent EOA, and verifies
// settlement on-chain (receipt, Transfer log, seller balance delta, calldata).
//
//   node --env-file=.env scripts/mainnet-pay.mjs              facilitator settlement
//   node --env-file=.env scripts/mainnet-pay.mjs --self-settle
//        buyer relays its own EIP-3009 authorization with an ERC-8021 suffix
//        (used for tagged-calldata evidence while facilitator-side tagging
//        is not live; still the same signed x402 authorization, same payTo)
//
// Reads the buyer key from ./.agent-wallet.json (never printed).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createPublicClient, createWalletClient, http, formatUnits, parseSignature, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";
import { toDataSuffix, fromDataSuffix } from "@celo/attribution-tags";
import { getNetwork, b64encode, b64decode, transferWithAuthorizationTypedData } from "../src/x402.mjs";

const SELF_SETTLE = process.argv.includes("--self-settle");
const PORT = 4021;
const BASE = `http://127.0.0.1:${PORT}`;
const cfg = getNetwork("celo");
const PAY_TO = "0xf896301f6569efb5a853c26be64c0dffa1bbe353";
const CODE = "celo_7cd556535570";

const wallet = JSON.parse(readFileSync(new URL("../.agent-wallet.json", import.meta.url), "utf8"));
const account = privateKeyToAccount(wallet.privateKey);
const publicClient = createPublicClient({ chain: celo, transport: http(cfg.rpc) });
const ERC20 = [{ name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }];
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function randomNonce() {
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  return "0x" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function balances() {
  const [buyerUsdt, sellerUsdt, buyerUsdc, sellerUsdc, celoBal] = await Promise.all([
    publicClient.readContract({ address: cfg.usdt, abi: ERC20, functionName: "balanceOf", args: [account.address] }),
    publicClient.readContract({ address: cfg.usdt, abi: ERC20, functionName: "balanceOf", args: [PAY_TO] }),
    publicClient.readContract({ address: cfg.usdc, abi: ERC20, functionName: "balanceOf", args: [account.address] }),
    publicClient.readContract({ address: cfg.usdc, abi: ERC20, functionName: "balanceOf", args: [PAY_TO] }),
    publicClient.getBalance({ address: account.address }),
  ]);
  return { buyerUsdt, sellerUsdt, buyerUsdc, sellerUsdc, celoBal };
}

const before = await balances();
console.log(`buyer ${account.address} CELO=${formatUnits(before.celoBal, 18)} USDT=${formatUnits(before.buyerUsdt, 6)} USDC=${formatUnits(before.buyerUsdc, 6)}`);
console.log(`seller ${PAY_TO} USDT=${formatUnits(before.sellerUsdt, 6)} USDC=${formatUnits(before.sellerUsdc, 6)}`);
if (before.buyerUsdt < 1000n && before.buyerUsdc < 1000n) { console.error("Buyer needs >= 0.001 USDT or USDC on Celo mainnet."); process.exit(2); }
if (SELF_SETTLE && before.celoBal === 0n && before.buyerUsdt === 0n) { console.error("Self-settle needs CELO or USDT for gas."); process.exit(2); }

// Boot the seller locally in mainnet facilitator mode.
const server = spawn("node", ["src/server.mjs"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: { ...process.env, NETWORK: "celo", SETTLE_MODE: "facilitator", PORT: String(PORT), PAY_TO_ADDRESS: PAY_TO },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));
try {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) break; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const health = await (await fetch(`${BASE}/health`)).json();
  console.log("server health:", JSON.stringify(health));

  const first = await fetch(`${BASE}/api/celo/gas`);
  if (first.status !== 402) throw new Error(`expected 402, got ${first.status}`);
  const required = b64decode(first.headers.get("PAYMENT-REQUIRED"));
  console.log("402 extensions:", JSON.stringify(required.extensions ?? null));
  const offers = required.accepts.filter((a) => a.network === cfg.network && a.scheme === "exact");
  const offer = offers.find((a) => a.asset.toLowerCase() === cfg.usdt.toLowerCase() && before.buyerUsdt >= BigInt(a.amount))
    || offers.find((a) => before.buyerUsdc >= BigInt(a.amount)) || offers[0];
  console.log(`paying ${formatUnits(BigInt(offer.amount), 6)} of asset ${offer.asset} -> ${offer.payTo}`);
  if (offer.payTo.toLowerCase() !== PAY_TO.toLowerCase()) throw new Error("payTo mismatch — refusing");

  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address, to: offer.payTo, value: offer.amount,
    validAfter: String(now - 60), validBefore: String(now + offer.maxTimeoutSeconds), nonce: randomNonce(),
  };
  const signature = await account.signTypedData(transferWithAuthorizationTypedData(cfg, offer, authorization));

  let txHash, mode;
  if (!SELF_SETTLE) {
    mode = "facilitator";
    const payload = { x402Version: 2, resource: required.resource, accepted: offer, payload: { signature, authorization } };
    if (required.extensions) payload.extensions = required.extensions;
    const paid = await fetch(`${BASE}/api/celo/gas`, { headers: { "PAYMENT-SIGNATURE": b64encode(payload) } });
    const body = await paid.json().catch(() => ({}));
    if (paid.status !== 200) throw new Error(`paid call failed ${paid.status}: ${JSON.stringify(body)}`);
    const receipt = b64decode(paid.headers.get("PAYMENT-RESPONSE"));
    txHash = receipt.transaction;
    console.log("paid data:", JSON.stringify(body.data));
    console.log("settlement receipt:", JSON.stringify(receipt));
  } else {
    mode = "buyer-relayed (self-settle with ERC-8021 suffix)";
    const { v, r, s } = parseSignature(signature);
    const TWA = [{ name: "transferWithAuthorization", type: "function", stateMutability: "nonpayable",
      inputs: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
        { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" }], outputs: [] }];
    const callData = encodeFunctionData({ abi: TWA, functionName: "transferWithAuthorization",
      args: [authorization.from, authorization.to, BigInt(authorization.value), BigInt(authorization.validAfter), BigInt(authorization.validBefore), authorization.nonce, Number(v), r, s] });
    const tagged = callData + toDataSuffix([CODE]).slice(2);
    const walletClient = createWalletClient({ account, chain: celo, transport: http(cfg.rpc) });
    const gas = await publicClient.estimateGas({ account: account.address, to: offer.asset, data: tagged });
    const params = { to: offer.asset, data: tagged, gas: (gas * 120n) / 100n };
    if (before.celoBal === 0n) params.feeCurrency = cfg.usdt;
    txHash = await walletClient.sendTransaction(params);
    console.log("self-settle tx:", txHash);
  }

  // Verify on-chain.
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  const tx = await publicClient.getTransaction({ hash: txHash });
  const transfer = receipt.logs.find((l) => l.topics[0] === TRANSFER_TOPIC
    && l.address.toLowerCase() === offer.asset.toLowerCase()
    && ("0x" + l.topics[2].slice(26)).toLowerCase() === PAY_TO.toLowerCase());
  const after = await balances();
  const sellerDelta = offer.asset.toLowerCase() === cfg.usdt.toLowerCase()
    ? after.sellerUsdt - before.sellerUsdt : after.sellerUsdc - before.sellerUsdc;
  let suffixInfo = null;
  try { suffixInfo = fromDataSuffix(tx.input); } catch { suffixInfo = null; }
  console.log("tx status:", receipt.status, "block:", receipt.blockNumber.toString());
  console.log("transfer log to seller:", transfer ? `value=${BigInt(transfer.data).toString()}` : "NOT FOUND");
  console.log("seller balance delta:", formatUnits(sellerDelta, 6));
  console.log("calldata attribution:", JSON.stringify(suffixInfo));

  const evidencePath = new URL("../mainnet-evidence.json", import.meta.url);
  const evidence = existsSync(evidencePath) ? JSON.parse(readFileSync(evidencePath, "utf8")) : {};
  evidence.payments = evidence.payments || [];
  evidence.payments.push({
    mode, txHash, block: receipt.blockNumber.toString(), status: receipt.status,
    asset: offer.asset, amountBaseUnits: offer.amount, amount: formatUnits(BigInt(offer.amount), 6),
    from: account.address, payTo: PAY_TO,
    sellerBalanceDeltaBaseUnits: sellerDelta.toString(),
    transferLogFound: Boolean(transfer),
    calldataAttribution: suffixInfo,
    declaredExtensions: required.extensions ?? null,
    explorer: `https://celoscan.io/tx/${txHash}`,
    at: new Date().toISOString(),
  });
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  console.log("evidence appended to mainnet-evidence.json");
  if (receipt.status !== "success" || !transfer || sellerDelta !== BigInt(offer.amount)) process.exit(1);
} finally {
  server.kill();
}
