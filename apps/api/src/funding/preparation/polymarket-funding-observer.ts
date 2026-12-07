import type { Pool } from "@hunch/infra";
import { Interface } from "ethers";

import { decryptCredentialsString } from "../../lib/credentials-encryption.js";
import { polymarketL2Request } from "../../services/polymarket-clob-l2.js";
import { POLYMARKET_FUNDING_ROUTER_ABI } from "../../services/polymarket-funding-router.js";
import {
  fetchErc20BalanceOf,
  fetchEvmBlockNumber,
  fetchEvmCall,
} from "../../services/polygon-rpc.js";
import { fundingSidecarRuntimeConfig } from "../runtime/sidecar-runtime-config.js";
import type { PolymarketFundingObservation } from "./polymarket-funding-followup.js";

const fundingRouterInterface = new Interface(POLYMARKET_FUNDING_ROUTER_ABI);

function raw(value: unknown): string | null {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/u.test(value)
    ? value
    : null;
}

async function loadClobCredential(input: {
  db: Pick<Pool, "query">;
  userId: string;
  signerAddress: string;
  depositWallet: string;
  directTransfer?: boolean;
}) {
  const { rows } = await input.db.query<{
    api_key: string | null;
    api_secret_enc: string | null;
    api_passphrase_enc: string | null;
    funder_address: string | null;
  }>(
    `
      select api_key, api_secret_enc, api_passphrase_enc, funder_address
      from user_venue_credentials
      where user_id = $1
        and venue = 'polymarket'
        and funding_account_identifier_equal(
              'ethereum',
              wallet_address,
              $2
            )
        and is_active = true
      order by last_used_at desc nulls last, updated_at desc, created_at desc
      limit 1
    `,
    [input.userId, input.signerAddress],
  );
  const credential = rows[0];
  if (
    !credential?.api_key ||
    !credential.api_secret_enc ||
    !credential.api_passphrase_enc ||
    (input.directTransfer &&
      credential.funder_address?.toLowerCase() !==
        input.depositWallet.toLowerCase())
  ) {
    return null;
  }
  return {
    apiKey: credential.api_key,
    secret: credential.api_secret_enc,
    passphrase: credential.api_passphrase_enc,
  };
}

export async function hasDirectPusdClobCredential(
  input: Omit<Parameters<typeof loadClobCredential>[0], "directTransfer">,
): Promise<boolean> {
  return (
    (await loadClobCredential({ ...input, directTransfer: true })) !== null
  );
}

async function clobBalance(
  input: Parameters<typeof loadClobCredential>[0] & {
    encryptionKey: Buffer;
  },
): Promise<string | null> {
  const credential = await loadClobCredential(input);
  if (!credential) return null;
  const clob = {
    baseUrl: fundingSidecarRuntimeConfig.polymarketClobBase,
    timeoutMs: 10_000,
    address: input.signerAddress,
    creds: {
      apiKey: credential.apiKey,
      apiSecret: decryptCredentialsString(
        credential.secret,
        input.encryptionKey,
      ),
      apiPassphrase: decryptCredentialsString(
        credential.passphrase,
        input.encryptionKey,
      ),
    },
    method: "GET" as const,
  };
  const params = "asset_type=COLLATERAL&signature_type=3";
  if (input.directTransfer) {
    const refreshed = await polymarketL2Request({
      ...clob,
      requestPath: `/balance-allowance/update?${params}`,
    });
    if (!refreshed.ok) return null;
  }
  const response = await polymarketL2Request({
    ...clob,
    requestPath: `/balance-allowance?${params}`,
  });
  if (
    !response.ok ||
    !response.payload ||
    typeof response.payload !== "object"
  ) {
    return null;
  }
  return raw((response.payload as Record<string, unknown>).balance);
}

export async function observePolymarketFundingRuntimeSidecar(input: {
  db: Pick<Pool, "query">;
  encryptionKey: Buffer;
  userId: string;
  signerAddress: string;
  depositWallet: string;
  directTransfer?: boolean;
  receiptBlockRaw?: string;
}): Promise<PolymarketFundingObservation | null> {
  const routerAddress =
    fundingSidecarRuntimeConfig.polymarketFundingRouterAddress;
  if (!routerAddress && !input.directTransfer) return null;
  const rpc = {
    rpcUrl: fundingSidecarRuntimeConfig.polygonRpcUrl,
    timeoutMs: fundingSidecarRuntimeConfig.polygonRpcTimeoutMs,
  };
  try {
    const blockNumber = input.directTransfer
      ? await fetchEvmBlockNumber({ ...rpc, maxAttempts: 1, bypassCache: true })
      : undefined;
    if (
      blockNumber !== undefined &&
      (!input.receiptBlockRaw || blockNumber < BigInt(input.receiptBlockRaw))
    )
      return null;
    const [depositPusdRaw, nonceResult, clobPusdRaw] = await Promise.all([
      fetchErc20BalanceOf({
        ...rpc,
        tokenAddress: fundingSidecarRuntimeConfig.polymarketPusdAddress,
        owner: input.depositWallet,
        ...(blockNumber !== undefined ? { blockNumber } : {}),
      }),
      input.directTransfer
        ? null
        : fetchEvmCall({
            ...rpc,
            to: routerAddress,
            data: fundingRouterInterface.encodeFunctionData("fundingNonce", [
              input.signerAddress,
            ]),
          }),
      clobBalance(input).catch(() => null),
    ]);
    const decoded =
      nonceResult === null
        ? null
        : (fundingRouterInterface.decodeFunctionResult(
            "fundingNonce",
            nonceResult,
          ) as unknown);
    const nonce = Array.isArray(decoded) ? decoded[0] : null;
    if (!input.directTransfer && typeof nonce !== "bigint") return null;
    return {
      routerNonceRaw: typeof nonce === "bigint" ? nonce.toString() : null,
      depositPusdRaw: depositPusdRaw.toString(),
      clobPusdRaw,
      observedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
