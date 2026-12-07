// End-to-end self-test. Spends nothing and needs no funds or API key:
//   1. Boots the server on Celo Sepolia with SETTLE_MODE=mock.
//   2. Free service card + health (checks the real facilitator is live).
//   3. Unpaid call -> expects 402, decodes PAYMENT-REQUIRED.
//   4. Signs an EIP-3009 authorization with a throwaway key and checks the
//      signature locally (EIP-712 recovery), then asks the REAL Celo Sepolia
//      facilitator to /verify it (an unfunded key is expected to fail the
//      balance simulation — that still proves the payload shape is accepted;
//      a signature/domain error would be a real bug and fails this test).
//   5. Paid retry against the mock-settling server -> expects 200 + live chain data.
// Exit code 0 = all checks passed.

import { spawn } from "node:child_process";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { verifyTypedData } from "viem";
import { getNetwork, b64encode, b64decode, transferWithAuthorizationTypedData, verifyPayment } from "./x402.mjs";

const PORT = 4021;
const BASE = `http://127.0.0.1:${PORT}`;
const cfg = getNetwork("celo-sepolia");
let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? " — " + extra : ""}`);
  if (!ok) failures++;
};

const server = spawn("node", ["src/server.mjs"], {
  env: { ...process.env, PORT: String(PORT), NETWORK: "celo-sepolia", SETTLE_MODE: "mock" },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

try {
  // Wait for the server to accept connections.
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  const card = await (await fetch(`${BASE}/`)).json();
  check("service card lists paid endpoints", card.endpoints?.length === 3, card.name);

  const health = await (await fetch(`${BASE}/health`)).json();
  check("Celo facilitator reachable", health.facilitator === "live", cfg.facilitator);

  const unpaid = await fetch(`${BASE}/api/celo/gas`);
  check("unpaid call returns 402", unpaid.status === 402);
  const required = b64decode(unpaid.headers.get("PAYMENT-REQUIRED"));
  const offer = required.accepts[0];
  check("402 terms: exact scheme on Celo Sepolia", offer.scheme === "exact" && offer.network === "eip155:11142220");
  check("402 terms: Sepolia USDC asset + EIP-712 domain", offer.asset === cfg.usdc && offer.extra.name === "USDC" && offer.extra.version === "2");
  check("402 terms: price is $0.001", offer.amount === "1000", `amount=${offer.amount}`);

  const account = privateKeyToAccount(generatePrivateKey());
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address, to: offer.payTo, value: offer.amount,
    validAfter: String(now - 60), validBefore: String(now + offer.maxTimeoutSeconds),
    nonce: "0x" + "ab".repeat(32),
  };
  const typed = transferWithAuthorizationTypedData(cfg, offer, authorization);
  const signature = await account.signTypedData(typed);
  const sigOk = await verifyTypedData({ address: account.address, ...typed, signature });
  check("EIP-3009 signature verifies locally (EIP-712 recovery)", sigOk);

  const payload = { x402Version: 2, resource: required.resource, accepted: offer, payload: { signature, authorization } };
  const v = await verifyPayment(cfg, payload, offer);
  const fundsOnly = !v.isValid && /insufficient|balance|funds|allowance/i.test(v.invalidReason || "");
  check(
    "real facilitator /verify accepts payload shape",
    v.isValid || fundsOnly,
    v.isValid ? "isValid=true" : `invalidReason=${v.invalidReason} (unfunded throwaway key: expected)`
  );

  const paid = await fetch(`${BASE}/api/celo/gas`, { headers: { "PAYMENT-SIGNATURE": b64encode(payload) } });
  const body = await paid.json();
  check("paid retry returns 200", paid.status === 200);
  check("paid response carries live Celo data", typeof body.data?.latestBlock === "string", `block=${body.data?.latestBlock}`);
  check("paid response carries settlement receipt", body.payment?.success === true && !!paid.headers.get("PAYMENT-RESPONSE"));

  const bad = await fetch(`${BASE}/api/celo/gas`, { headers: { "PAYMENT-SIGNATURE": b64encode({ ...payload, accepted: { ...offer, amount: "1" } }) } });
  check("tampered payment terms are rejected with 402", bad.status === 402);
} finally {
  server.kill("SIGTERM");
}

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
