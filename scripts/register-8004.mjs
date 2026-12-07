// ERC-8004 mainnet registration for CeloPay Data Agent.
// Sends register(agentURI) to the Celo Identity Registry with an ERC-8021
// attribution suffix appended to the calldata, then verifies ownership.
// Usage: node scripts/register-8004.mjs
// Reads the agent key from ./.agent-wallet.json (never printed).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createPublicClient, createWalletClient, http, encodeFunctionData, parseEventLogs, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { celo } from "viem/chains";
import { toDataSuffix, fromDataSuffix } from "@celo/attribution-tags";

const REGISTRY = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const USDT = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e";
const AGENT_URI = "https://raw.githubusercontent.com/1263881hxw-cyber/celo-x402-agent/main/agent-registration.json";
const CODE = "celo_7cd556535570";

const ABI = [
  { name: "register", type: "function", stateMutability: "nonpayable", inputs: [{ name: "agentURI", type: "string" }], outputs: [{ type: "uint256" }] },
  { name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "address" }] },
  { name: "tokenURI", type: "function", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "string" }] },
  { name: "getAgentWallet", type: "function", stateMutability: "view", inputs: [{ name: "agentId", type: "uint256" }], outputs: [{ type: "address" }] },
  { name: "Registered", type: "event", inputs: [{ name: "agentId", type: "uint256", indexed: true }, { name: "agentURI", type: "string", indexed: false }, { name: "owner", type: "address", indexed: true }] },
];
const ERC20 = [{ name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }];

const wallet = JSON.parse(readFileSync(new URL("../.agent-wallet.json", import.meta.url), "utf8"));
const account = privateKeyToAccount(wallet.privateKey);
const publicClient = createPublicClient({ chain: celo, transport: http("https://forno.celo.org") });
const walletClient = createWalletClient({ account, chain: celo, transport: http("https://forno.celo.org") });

const [celoBal, usdtBal] = await Promise.all([
  publicClient.getBalance({ address: account.address }),
  publicClient.readContract({ address: USDT, abi: ERC20, functionName: "balanceOf", args: [account.address] }),
]);
console.log(`agent ${account.address} CELO=${formatUnits(celoBal, 18)} USDT=${formatUnits(usdtBal, 6)}`);
if (celoBal === 0n && usdtBal === 0n) {
  console.error("No CELO and no USDT for gas. Fund the agent EOA first (faucets).");
  process.exit(2);
}

// agentURI must resolve before registering.
const uriRes = await fetch(AGENT_URI);
if (!uriRes.ok) { console.error(`agentURI not reachable: HTTP ${uriRes.status}`); process.exit(2); }
console.log("agentURI reachable:", AGENT_URI);

const callData = encodeFunctionData({ abi: ABI, functionName: "register", args: [AGENT_URI] });
const suffix = toDataSuffix([CODE]);
const taggedData = callData + suffix.slice(2);
console.log("attribution suffix:", suffix);
console.log("suffix parses back to:", JSON.stringify(fromDataSuffix(taggedData)));

const gas = await publicClient.estimateGas({ account: account.address, to: REGISTRY, data: taggedData });
console.log("estimated gas:", gas.toString());

const txParams = { to: REGISTRY, data: taggedData, gas: (gas * 120n) / 100n };
if (celoBal === 0n) {
  // Pay gas in USDT via Celo fee abstraction.
  txParams.feeCurrency = USDT;
  console.log("paying gas in USDT (fee abstraction)");
}
const hash = await walletClient.sendTransaction(txParams);
console.log("registration tx:", hash);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
console.log("status:", receipt.status, "block:", receipt.blockNumber.toString(), "gasUsed:", receipt.gasUsed.toString());
if (receipt.status !== "success") process.exit(1);

const events = parseEventLogs({ abi: ABI, logs: receipt.logs, eventName: "Registered" });
if (!events.length) { console.error("Registered event not found"); process.exit(1); }
const agentId = events[0].args.agentId;
console.log("agentId:", agentId.toString(), "owner:", events[0].args.owner);

const [owner, tokenURI, agentWallet] = await Promise.all([
  publicClient.readContract({ address: REGISTRY, abi: ABI, functionName: "ownerOf", args: [agentId] }),
  publicClient.readContract({ address: REGISTRY, abi: ABI, functionName: "tokenURI", args: [agentId] }),
  publicClient.readContract({ address: REGISTRY, abi: ABI, functionName: "getAgentWallet", args: [agentId] }),
]);
console.log("ownerOf:", owner);
console.log("tokenURI:", tokenURI);
console.log("agentWallet:", agentWallet);

const evidencePath = new URL("../mainnet-evidence.json", import.meta.url);
const evidence = existsSync(evidencePath) ? JSON.parse(readFileSync(evidencePath, "utf8")) : {};
evidence.erc8004 = {
  registry: REGISTRY,
  agentId: agentId.toString(),
  owner,
  agentWallet,
  agentURI: AGENT_URI,
  registrationTx: hash,
  registrationBlock: receipt.blockNumber.toString(),
  attributionCode: CODE,
  calldataSuffix: suffix,
  explorer: `https://celoscan.io/tx/${hash}`,
  registeredAt: new Date().toISOString(),
};
writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
console.log("evidence written to mainnet-evidence.json");
