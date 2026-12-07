// CeloPay Data Agent — a paid API service for AI agents, settled in USDC on Celo via x402.
//
//   GET /                       free   service card (endpoints + prices)
//   GET /health                 free   liveness + facilitator reachability
//   GET /api/celo/gas           $0.001 live Celo gas price, latest block, transfer cost estimate
//   GET /api/celo/balance/:addr $0.002 CELO + USDC + USDT balances for an address
//   GET /api/celo/block/:n      $0.001 block summary (hash, tx count, timestamp, gas used)
//
// Unpaid calls to paid routes return HTTP 402 with a PAYMENT-REQUIRED header.
// Paid retries carry a PAYMENT-SIGNATURE header (EIP-3009 authorization);
// the server verifies via the Celo facilitator, runs the handler, then settles.
// A handler that throws never settles, so a failed call costs the buyer nothing.

import express from "express";
import { createPublicClient, http, formatUnits, getAddress } from "viem";
import { celo, celoSepolia } from "viem/chains";
import {
  getNetwork, paymentRequirements, paymentRequiredBody,
  b64encode, b64decode, verifyPayment, settlePayment,
} from "./x402.mjs";

const NETWORK_NAME = process.env.NETWORK || "celo";
const cfg = getNetwork(NETWORK_NAME);
const PAY_TO = process.env.PAY_TO_ADDRESS || "0xf896301f6569efb5a853c26be64c0dffa1bbe353";
const API_KEY = process.env.X402_API_KEY || "";
const SETTLE_MODE = process.env.SETTLE_MODE || "facilitator"; // facilitator | mock
const PORT = Number(process.env.PORT || 4020);

const chain = NETWORK_NAME === "celo" ? celo : celoSepolia;
const client = createPublicClient({ chain, transport: http(cfg.rpc) });

const ERC20 = [
  { name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { name: "decimals", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
];

async function tokenBalance(token, address) {
  if (!token) return null;
  const [raw, decimals] = await Promise.all([
    client.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [address] }),
    client.readContract({ address: token, abi: ERC20, functionName: "decimals" }),
  ]);
  return { raw: raw.toString(), formatted: formatUnits(raw, decimals), decimals };
}

const ROUTES = {
  "GET /api/celo/gas": {
    price: "1000", // $0.001 USDC
    description: "Live Celo gas price, latest block number, and estimated ERC-20 transfer cost",
    handler: async () => {
      const [gasPrice, blockNumber] = await Promise.all([client.getGasPrice(), client.getBlockNumber()]);
      const transferGas = 65000n;
      return {
        network: cfg.network,
        gasPriceWei: gasPrice.toString(),
        gasPriceGwei: formatUnits(gasPrice, 9),
        latestBlock: blockNumber.toString(),
        estimatedErc20TransferCostCelo: formatUnits(gasPrice * transferGas, 18),
      };
    },
  },
  "GET /api/celo/balance/:address": {
    price: "2000", // $0.002 USDC
    description: "CELO, USDC and USDT balances for a Celo address",
    handler: async (req) => {
      const address = getAddress(req.params.address);
      const [native, usdc, usdt] = await Promise.all([
        client.getBalance({ address }),
        tokenBalance(cfg.usdc, address),
        tokenBalance(cfg.usdt, address),
      ]);
      return {
        address,
        network: cfg.network,
        balances: {
          CELO: { raw: native.toString(), formatted: formatUnits(native, 18) },
          USDC: usdc,
          USDT: usdt,
        },
      };
    },
  },
  "GET /api/celo/block/:number": {
    price: "1000", // $0.001 USDC
    description: "Celo block summary: hash, timestamp, transaction count, gas used",
    handler: async (req) => {
      const block = await client.getBlock({ blockNumber: BigInt(req.params.number) });
      return {
        network: cfg.network,
        number: block.number.toString(),
        hash: block.hash,
        timestamp: Number(block.timestamp),
        transactionCount: block.transactions.length,
        gasUsed: block.gasUsed.toString(),
        gasLimit: block.gasLimit.toString(),
      };
    },
  },
};

function requirementsFor(route, req) {
  const accepts = [
    paymentRequirements(cfg, { amount: route.price, payTo: PAY_TO, asset: cfg.usdc, name: "USDC", version: "2" }),
  ];
  if (cfg.usdt) {
    accepts.push(paymentRequirements(cfg, { amount: route.price, payTo: PAY_TO, asset: cfg.usdt, name: "Tether USD", version: "1" }));
  }
  return paymentRequiredBody(cfg, {
    resource: `${req.protocol}://${req.get("host")}${req.originalUrl}`,
    description: route.description,
    accepts,
  });
}

function send402(res, body) {
  res.status(402).set("PAYMENT-REQUIRED", b64encode(body)).json({});
}

// x402 paywall middleware: verify -> run handler -> settle -> serve with receipt.
function paywall(route) {
  return async (req, res) => {
    const required = requirementsFor(route, req);
    const header = req.get("PAYMENT-SIGNATURE");
    if (!header) return send402(res, required);

    let payload;
    try { payload = b64decode(header); } catch { return send402(res, { ...required, error: "invalid_payment_header" }); }

    const accepted = payload.accepted;
    const match = required.accepts.find(
      (a) => a.asset.toLowerCase() === String(accepted?.asset || "").toLowerCase() && a.amount === String(accepted?.amount || "")
    );
    if (!match) return send402(res, { ...required, error: "payment_terms_mismatch" });

    // 1) Verify with the Celo facilitator (open endpoint, no key needed).
    let verification;
    if (SETTLE_MODE === "mock") {
      verification = { isValid: true, payer: payload.payload?.authorization?.from ?? null, mocked: true };
    } else {
      verification = await verifyPayment(cfg, payload, match);
      if (!verification.isValid) {
        return send402(res, { ...required, error: `verification_failed:${verification.invalidReason || "unknown"}` });
      }
    }

    // 2) Run the paid handler BEFORE settling: a failing call must cost nothing.
    let data;
    try {
      data = await route.handler(req);
    } catch (err) {
      return res.status(502).json({ error: "upstream_failed", detail: String(err.message || err) });
    }

    // 3) Settle on-chain through the facilitator (it pays the gas).
    let receipt;
    if (SETTLE_MODE === "mock") {
      receipt = { success: true, transaction: "0x" + "00".repeat(32), network: cfg.network, payer: verification.payer, mocked: true };
    } else {
      if (!API_KEY) {
        return res.status(503).json({ error: "settlement_unavailable", detail: "X402_API_KEY not configured on this server" });
      }
      const settled = await settlePayment(cfg, payload, match, API_KEY);
      if (!settled.success) {
        return send402(res, { ...required, error: `settlement_failed:${settled.errorReason || settled.status}` });
      }
      receipt = { success: true, transaction: settled.transaction, network: settled.network, payer: settled.payer };
    }

    res.set("PAYMENT-RESPONSE", b64encode(receipt)).json({ data, payment: receipt });
  };
}

const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    name: "CeloPay Data Agent",
    description: "Pay-per-call Celo chain data for AI agents. No accounts, no API keys — pay in USDC/USDT on Celo via x402.",
    network: cfg.network,
    facilitator: cfg.facilitator,
    payTo: PAY_TO,
    settleMode: SETTLE_MODE,
    endpoints: Object.entries(ROUTES).map(([route, r]) => ({
      route,
      priceUsdc: (Number(r.price) / 1e6).toFixed(6),
      description: r.description,
    })),
    howToPay: "Call a paid route, read the 402 PAYMENT-REQUIRED header, sign the EIP-3009 authorization, retry with PAYMENT-SIGNATURE. See src/agent.mjs for a reference buyer.",
  });
});

app.get("/health", async (req, res) => {
  let facilitator = "unreachable";
  try {
    const r = await fetch(`${cfg.facilitator}/supported`);
    if (r.ok) facilitator = "live";
  } catch { /* keep unreachable */ }
  res.json({ ok: true, network: cfg.network, facilitator, settleMode: SETTLE_MODE });
});

for (const [route, r] of Object.entries(ROUTES)) {
  const path = route.replace(/^GET /, "");
  app.get(path, paywall(r));
}

app.listen(PORT, () => {
  console.log(`CeloPay Data Agent listening on http://127.0.0.1:${PORT}`);
  console.log(`network=${cfg.network} facilitator=${cfg.facilitator} payTo=${PAY_TO} settleMode=${SETTLE_MODE}`);
});
