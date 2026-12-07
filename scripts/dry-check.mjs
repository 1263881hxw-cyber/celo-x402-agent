import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { privateKeyToAccount } from "viem/accounts";
import { b64decode, b64encode, transferWithAuthorizationTypedData, getNetwork, verifyPayment } from "../src/x402.mjs";
const cfg = getNetwork("celo");
const server = spawn("node", ["--env-file=.env", "src/server.mjs"], { cwd: "/home/hatch/workspace/goals/goal-4/hidden_files/celo-agent", env: { ...process.env, NETWORK: "celo", SETTLE_MODE: "facilitator", PORT: "4021" }, stdio: ["ignore", "pipe", "pipe"] });
server.stdout.on("data", d => process.stdout.write("[srv] " + d));
server.stderr.on("data", d => process.stderr.write("[srv] " + d));
try {
  let ok = false;
  for (let i = 0; i < 50 && !ok; i++) { try { const r = await fetch("http://127.0.0.1:4021/health"); ok = r.ok; } catch {} if (!ok) await new Promise(r => setTimeout(r, 200)); }
  console.log("health ok:", ok);
  const w = JSON.parse(readFileSync("/home/hatch/workspace/goals/goal-4/hidden_files/celo-agent/.agent-wallet.json", "utf8"));
  const acct = privateKeyToAccount(w.privateKey);
  const r = await fetch("http://127.0.0.1:4021/api/celo/gas");
  console.log("status", r.status);
  const req = b64decode(r.headers.get("PAYMENT-REQUIRED"));
  console.log("extensions:", JSON.stringify(req.extensions));
  const offer = req.accepts.find(a => a.asset.toLowerCase() === cfg.usdt.toLowerCase());
  const now = Math.floor(Date.now() / 1000);
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  const authorization = { from: acct.address, to: offer.payTo, value: offer.amount, validAfter: String(now - 60), validBefore: String(now + 120), nonce: "0x" + [...b].map(x => x.toString(16).padStart(2, "0")).join("") };
  const signature = await acct.signTypedData(transferWithAuthorizationTypedData(cfg, offer, authorization));
  const payload = { x402Version: 2, resource: req.resource, accepted: offer, payload: { signature, authorization }, extensions: req.extensions };
  const v = await verifyPayment(cfg, payload, offer);
  console.log("facilitator /verify:", v.status, "isValid:", v.isValid, "reason:", v.invalidReason);
  const paid = await fetch("http://127.0.0.1:4021/api/celo/gas", { headers: { "PAYMENT-SIGNATURE": b64encode(payload) } });
  console.log("paid retry status:", paid.status, JSON.stringify(await paid.json()).slice(0, 200));
} finally { server.kill(); }
