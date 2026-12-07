// x402 v2 protocol helpers for Celo.
// Wire format follows the x402 specification (x402Version 2):
//   - Unpaid request  -> HTTP 402 + PAYMENT-REQUIRED header (base64 JSON)
//   - Paid retry      -> PAYMENT-SIGNATURE header (base64 JSON, EIP-3009 payload)
//   - Settlement      -> Celo hosted facilitator /verify + /settle
// Facilitator docs: https://docs.celo.org/build/agents/x402

export const NETWORKS = {
  "celo": {
    network: "eip155:42220",
    chainId: 42220,
    facilitator: "https://api.x402.celo.org",
    rpc: "https://forno.celo.org",
    usdc: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C",
    usdt: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
  },
  "celo-sepolia": {
    network: "eip155:11142220",
    chainId: 11142220,
    facilitator: "https://api.x402.sepolia.celo.org",
    rpc: "https://forno.celo-sepolia.celo-testnet.org",
    usdc: "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
    usdt: null,
  },
};

export function getNetwork(name) {
  const cfg = NETWORKS[name];
  if (!cfg) throw new Error(`unknown network "${name}" (use celo | celo-sepolia)`);
  return cfg;
}

// Build one `accepts` entry (PaymentRequirements) for the exact/EIP-3009 scheme.
export function paymentRequirements(cfg, { amount, payTo, asset, name = "USDC", version = "2", maxTimeoutSeconds = 120 }) {
  return {
    scheme: "exact",
    network: cfg.network,
    amount: String(amount), // base units (USDC/USDT: 6 decimals)
    asset,
    payTo,
    maxTimeoutSeconds,
    extra: { name, version, assetTransferMethod: "eip3009" },
  };
}

// ERC-8021 attribution code (Celo builder code). Declared in the 402 as the
// x402 `builder-code` extension; the client echoes it in the payment payload
// and the facilitator appends the ERC-8021 calldata suffix at settlement.
export const ATTRIBUTION_CODE = "celo_7cd556535570";

export function paymentRequiredBody(cfg, { resource, description, mimeType = "application/json", accepts, error = "payment_required", attributionCode = ATTRIBUTION_CODE }) {
  const body = {
    x402Version: 2,
    error,
    resource: { url: resource, description, mimeType },
    accepts,
  };
  if (attributionCode) {
    body.extensions = { "builder-code": { info: { a: attributionCode } } };
  }
  return body;
}

export const b64encode = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
export const b64decode = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

async function facilitatorPost(cfg, path, body, apiKey) {
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["X-API-Key"] = apiKey;
  const res = await fetch(`${cfg.facilitator}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

// POST /verify — open endpoint, no API key. Checks signature + simulates the transfer.
export async function verifyPayment(cfg, paymentPayload, paymentRequirements) {
  const { status, json } = await facilitatorPost(cfg, "/verify", {
    x402Version: 2,
    paymentPayload,
    paymentRequirements,
  });
  return { status, isValid: json.isValid === true, invalidReason: json.invalidReason ?? null, payer: json.payer ?? null, raw: json };
}

// POST /settle — requires the facilitator API key (free credits for new accounts).
// The facilitator submits transferWithAuthorization on-chain and pays the gas.
export async function settlePayment(cfg, paymentPayload, paymentRequirements, apiKey) {
  const { status, json } = await facilitatorPost(cfg, "/settle", {
    x402Version: 2,
    paymentPayload,
    paymentRequirements,
  }, apiKey);
  return {
    status,
    success: json.success === true,
    transaction: json.transaction ?? null,
    network: json.network ?? cfg.network,
    payer: json.payer ?? null,
    errorReason: json.errorReason ?? json.error ?? null,
    raw: json,
  };
}

// EIP-712 typed data for EIP-3009 transferWithAuthorization.
export function transferWithAuthorizationTypedData(cfg, requirements, authorization) {
  return {
    domain: {
      name: requirements.extra.name,
      version: requirements.extra.version,
      chainId: cfg.chainId,
      verifyingContract: requirements.asset,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  };
}
