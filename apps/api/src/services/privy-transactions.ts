import { env } from "../env.js";
const PRIVY_WALLET_API_BASE_URL = "https://api.privy.io";
export function buildPrivyAppAuthHeaders(): HeadersInit {
  return {
    Authorization: `Basic ${Buffer.from(
      `${env.privyAppId}:${env.privyAppSecret}`,
    ).toString("base64")}`,
    Accept: "application/json",
    "privy-app-id": env.privyAppId,
  };
}

export async function listPrivyTransactionsByReference(input: {
  referenceId: string;
  signal?: AbortSignal;
}): Promise<unknown[]> {
  const url = new URL(`${PRIVY_WALLET_API_BASE_URL}/v1/transactions`);
  url.searchParams.set("reference_id", input.referenceId);
  const response = await fetch(url, {
    signal: input.signal,
    method: "GET",
    headers: buildPrivyAppAuthHeaders(),
  });
  const payload = (await response.json().catch(() => null)) as unknown;
  if (!response.ok) {
    throw new Error(`Privy reference lookup failed (${response.status})`);
  }
  const records = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === "object" &&
        "data" in payload &&
        Array.isArray(payload.data)
      ? payload.data
      : [];
  if (
    payload &&
    typeof payload === "object" &&
    "transactions" in payload &&
    Array.isArray(payload.transactions) &&
    !records.length
  )
    return payload.transactions;
  return records;
}
