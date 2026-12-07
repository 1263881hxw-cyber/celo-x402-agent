# CeloPay Data Agent — Mainnet status & evidence

Last updated: 2026-12-07 (mainnet completion run).

## What is live on Celo mainnet (chain 42220)

| Item | Status | Evidence |
| --- | --- | --- |
| Facilitator API key | **Created** | Key created for agent wallet `0x0A955d575e4E205C3C240B0F2Bd7cCBB554B7a85` via the facilitator's nonce-sign flow (`GET /api/keys/nonce` → sign → `POST /api/keys`). Response: `mainnetGrant: "granted"`, balances `{mainnet: 100, testnet: 1000}` free settlement credits. Key stored only in local `.env` (git-ignored), never committed. |
| 402 builder-code extension | **Live** | `GET /api/celo/gas` on mainnet mode returns 402 with `extensions: {"builder-code": {"info": {"a": "celo_7cd556535570"}}}`; the buyer echoes it in the payment payload. Verified 2026-12-07 via `scripts/dry-check.mjs`. |
| Facilitator `/verify` on mainnet | **Verified** | Real signed EIP-3009 payload for 0.001 USDT → facilitator answered `insufficient_funds` (payload shape accepted; buyer wallet not yet funded). |
| ERC-8004 registration file | **Published** | `agent-registration.json` in this repo; agentURI = `https://raw.githubusercontent.com/1263881hxw-cyber/celo-x402-agent/main/agent-registration.json` (HTTP 200 verified). |
| ERC-8004 on-chain registration | **Pending funding** | `scripts/register-8004.mjs` ready: `register(agentURI)` on Identity Registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` with ERC-8021 suffix appended. Blocked only by gas: agent wallet holds 0 CELO / 0 stablecoin. |
| Mainnet x402 payment | **Pending funding** | `scripts/mainnet-pay.mjs` ready (facilitator settlement; `--self-settle` variant relays the same authorization with an ERC-8021 suffix). Needs ≥0.001 USDT/USDC at the buyer wallet. |

## Funding blocker (why the two transactions are pending)

The hackathon's mainnet faucets (FaucetDrops: CELO code `PM2M4C`, USD₮ code
`QXO4ND`) closed at **2026-12-07 10:00 UTC** (`end_time` 1796637600 on both
faucet contracts). Claim attempts after that return
`Invalid or expired secret code.`; the USD₮ faucet also holds only
0.0492 USD₮, below its 0.10 claim amount. The agent wallet therefore has no
free source of CELO gas or stablecoin principal right now.

Amounts needed to finish (tiny, one-time):

- ~0.005 CELO for the ERC-8004 `register()` transaction, and
- 0.001 USDT (or USDC) for one paid `/api/celo/gas` call
  (settlement gas is covered by the facilitator's free credits).

Send to the agent wallet: `0x0A955d575e4E205C3C240B0F2Bd7cCBB554B7a85`.
Then run:

```bash
node scripts/register-8004.mjs
node --env-file=.env scripts/mainnet-pay.mjs
node --env-file=.env scripts/mainnet-pay.mjs --self-settle   # tagged-calldata evidence
```

Each script verifies on-chain (receipt status, `Registered` event /
Transfer log, seller balance delta, ERC-8021 suffix parse) and appends to
`mainnet-evidence.json`.

## Attribution (ERC-8021)

- Code: `celo_7cd556535570`
- Suffix (via `@celo/attribution-tags` `toDataSuffix`):
  `0x63656c6f5f376364353536353335353730110080218021802180218021802180218021`
- The 402 declares the x402 `builder-code` extension and the buyer echoes
  it. As of 2026-12-07 the Celo facilitator's `/supported` lists only
  `eip2612GasSponsoring` and `payment-identifier` extensions, so
  facilitator-side suffix appending is not live yet; the seller PayTo
  (`0xf896301f6569efb5a853c26be64c0dffa1bbe353`) is registered with the
  event, and the registration transaction plus the `--self-settle` payment
  carry the ERC-8021 suffix directly in calldata.

## Seller / payout

PayTo for every paid route: `0xf896301f6569efb5a853c26be64c0dffa1bbe353`
(Celo mainnet). Settlement moves funds buyer → PayTo inside the token
contract via EIP-3009 `transferWithAuthorization`; the facilitator only
relays and pays gas.
