# CeloPay Data Agent

**Pay-per-call Celo chain data for AI agents — no accounts, no API keys, no subscriptions. Agents pay in USDC/USDT on Celo over the x402 protocol, and settlement is handled by Celo's hosted facilitator.**

## The problem

AI agents increasingly need live on-chain data (gas prices, balances, block info) inside their reasoning loops. Today that means signing up for API providers, managing API keys, and pre-paying subscriptions — none of which an autonomous agent can do on its own. Micropayments below $0.01 are impossible with cards (fixed fees eat the payment), so per-call pricing for agent tooling has been stuck.

## The solution

CeloPay Data Agent sells three chain-data endpoints priced at $0.001–$0.002 per call, using [x402](https://docs.celo.org/build/agents/x402) — the HTTP-native payment protocol built on the `402 Payment Required` status code:

1. An agent calls a paid endpoint without payment.
2. The server replies `402` with a machine-readable `PAYMENT-REQUIRED` header (price, token, network, payee).
3. The agent checks the price against its budget, signs an EIP-3009 `transferWithAuthorization` off-chain (no gas needed), and retries with a `PAYMENT-SIGNATURE` header.
4. The server asks Celo's facilitator to `/verify` the authorization, runs the data handler, then `/settle`s — the facilitator submits the transfer on-chain and pays the gas. Funds move buyer → seller directly inside the token contract; nobody custodies anything.
5. The agent receives the data plus a `PAYMENT-RESPONSE` receipt with the settlement transaction hash.

A handler that throws never settles, so a failed call costs the buyer nothing.

## Endpoints

| Route | Price | Returns |
| --- | --- | --- |
| `GET /` | free | Service card: endpoints, prices, payment instructions |
| `GET /health` | free | Liveness + Celo facilitator reachability |
| `GET /api/celo/gas` | $0.001 | Live gas price, latest block, ERC-20 transfer cost estimate |
| `GET /api/celo/balance/:address` | $0.002 | CELO + USDC + USDT balances for an address |
| `GET /api/celo/block/:number` | $0.001 | Block hash, timestamp, transaction count, gas used/limit |

Prices are denominated in USDC base units (6 decimals) and are also offered in USDT on mainnet.

## Architecture

```
buyer agent ──GET /api/celo/gas──────────────────────────────▶ CeloPay server
            ◀──402 + PAYMENT-REQUIRED (price, asset, payTo)───
buyer agent ──GET + PAYMENT-SIGNATURE (EIP-3009 auth)────────▶ CeloPay server
                                                              │ POST /verify ──▶ Celo facilitator
                                                              │ run handler (Celo RPC via viem)
                                                              │ POST /settle ──▶ Celo facilitator (pays gas)
            ◀──200 + data + PAYMENT-RESPONSE (tx hash)────────
```

- `src/server.mjs` — Express resource server with an x402 paywall middleware (verify → run → settle → serve).
- `src/x402.mjs` — x402 v2 protocol helpers: payment requirements, EIP-712 typed data, facilitator client.
- `src/agent.mjs` — reference buyer agent: discovers terms from the 402, enforces a per-call budget cap, signs, pays, prints data + receipt.
- `src/demo.mjs` — zero-spend end-to-end self-test (see below).

## Celo / x402 integration points

- **Facilitator:** Celo's hosted x402 facilitator — mainnet `https://api.x402.celo.org`, Celo Sepolia `https://api.x402.sepolia.celo.org` ([docs](https://docs.celo.org/build/agents/x402)). `/verify` is open; `/settle` uses an API key (free credits for new accounts, created at [x402.celo.org](https://x402.celo.org)).
- **Networks:** mainnet `eip155:42220`, Sepolia `eip155:11142220` (switch with `NETWORK`).
- **Assets:** USDC `0xcebA9300f2b948710d2653dD7B07f33A8B32118C` (EIP-712 domain `USDC`/`2`) and USDT `0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e` (domain `Tether USD`/`1`) on mainnet; USDC `0x01C5C0122039549AD1493B8220cABEdD739BC44E` on Sepolia. Asset addresses and domains were taken from the facilitator's live `/supported` response.
- **Scheme:** x402 `exact` with EIP-3009 `transferWithAuthorization` — buyers sign off-chain and need no CELO for gas; the facilitator sponsors settlement gas.
- **Chain data:** read live from Celo public RPC (`forno.celo.org`) via viem.

## Run it

Requires Node.js ≥ 20.

```bash
npm install
cp .env.example .env   # set PAY_TO_ADDRESS and X402_API_KEY
npm start              # mainnet by default; NETWORK=celo-sepolia for testnet
```

Self-test (spends nothing, no funds or API key needed — boots a Sepolia server with mock settlement, exercises the full 402 → sign → verify → paid flow against the real facilitator's `/verify`, and checks live chain data):

```bash
npm run demo
```

Buy a call with the reference agent (needs a throwaway key holding a little USDC on Celo):

```bash
BUYER_PRIVATE_KEY=0x... npm run agent -- gas
BUYER_PRIVATE_KEY=0x... npm run agent -- balance 0xYourAddress
BUYER_PRIVATE_KEY=0x... npm run agent -- block 12345678
```

## Configuration

| Env var | Purpose |
| --- | --- |
| `NETWORK` | `celo` (mainnet, default) or `celo-sepolia` |
| `PAY_TO_ADDRESS` | Celo address that receives payments (public address only) |
| `X402_API_KEY` | Celo facilitator API key for `/settle` |
| `SETTLE_MODE` | `facilitator` (real settlement) or `mock` (local demo only) |
| `PORT` | Server port (default 4020) |
| `BUYER_PRIVATE_KEY` | Buyer agent's throwaway key (never commit) |
| `MAX_PRICE_USDC` | Buyer agent per-call budget cap (default 0.01) |

## Mainnet status

Mainnet wiring is complete: facilitator API key created (100 free mainnet settlement credits), the 402 declares the ERC-8021 `builder-code` extension (`celo_7cd556535570`), and the facilitator's mainnet `/verify` accepts our payment payloads. The ERC-8004 registration file is published at `agent-registration.json`; the on-chain registration and first paid mainnet call are scripted (`scripts/register-8004.mjs`, `scripts/mainnet-pay.mjs`) and pending a tiny amount of CELO/stablecoin at the agent wallet after the hackathon faucets closed on 2026-12-07. Full status and evidence: [MAINNET.md](MAINNET.md).

## Security notes

- The resource server is keyless: it only advertises a public receiving address and never signs anything.
- Payment terms are re-checked server-side against the route's own requirements before verification; tampered payloads are rejected with a fresh 402.
- Settlement receipts should be confirmed on-chain (e.g. via Celoscan) before delivering anything of high value.
- `.env` is git-ignored; no keys are committed.

## License

MIT
