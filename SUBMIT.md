# Submission draft — Celo "Agents Open for Business" (Loops House)

## Project name
CeloPay Data Agent

## One-line pitch
A pay-per-call Celo chain-data API that AI agents buy autonomously in USDC/USDT over x402 — no accounts, no API keys, no subscriptions.

## What it does
CeloPay Data Agent sells three live Celo data endpoints (gas price + transfer cost, address balances in CELO/USDC/USDT, and block summaries) priced at $0.001–$0.002 per call. Payment runs over the x402 protocol settled on Celo:

1. An agent calls a paid endpoint and receives HTTP 402 with machine-readable payment terms.
2. The agent checks the price against its budget cap, signs an EIP-3009 authorization off-chain (no CELO needed for gas), and retries with a PAYMENT-SIGNATURE header.
3. The server verifies the authorization through Celo's hosted facilitator, runs the data handler, then settles on-chain — the facilitator pays the gas and funds move directly buyer → seller.
4. The agent gets the data plus a settlement receipt (transaction hash).

The repo also ships a reference buyer agent that performs the whole discover → budget-check → sign → pay loop autonomously, so other agents can copy the pattern in minutes. A failing data call never settles, so buyers are never charged for errors.

## Why Celo
Sub-cent pricing only works where settlement is fast and nearly free: Celo's ~1s blocks and sub-$0.001 gas, plus the official Celo x402 facilitator (gas-sponsored EIP-3009 settlement for USDC/USDT), make $0.001 API calls economically real. Agents need no CELO balance and no onboarding — just a wallet with stablecoins.

## Tech stack
- Node.js 24 + Express (resource server with x402 v2 paywall middleware)
- viem (Celo RPC reads, EIP-712/EIP-3009 signing and verification)
- Celo hosted x402 facilitator (api.x402.celo.org / api.x402.sepolia.celo.org) for /verify and /settle
- x402 `exact` scheme, EIP-3009 `transferWithAuthorization`, USDC + USDT on Celo mainnet (eip155:42220), USDC on Celo Sepolia

## Demo
- `npm run demo` — zero-spend end-to-end self-test: boots the server on Celo Sepolia, runs the full 402 → sign → facilitator /verify → paid-response flow (12 checks, all passing), including a live call to the real Celo facilitator and live chain data.
- `npm start` + `npm run agent -- gas` — real purchase flow with a funded throwaway wallet (mainnet-ready; settlement requires a free Celo facilitator API key).

## Links
- Repository: https://github.com/1263881hxw-cyber/celo-x402-agent
- Celo x402 docs: https://docs.celo.org/build/agents/x402

## Notes for reviewers
The server is keyless (it only advertises a public payee address). Payment terms are re-validated server-side before verification; tampered payloads are rejected. Settlement receipts carry the on-chain transaction hash for Celoscan verification.
