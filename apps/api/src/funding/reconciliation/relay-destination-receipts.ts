import { sameAsset } from "../domain/asset-identity.js";
import { RELAY_ROUTE_SPECS } from "../../funding-providers/relay/mappings.js";
import { CASH } from "../../world/cash.js";
import { networkCreditLamports } from "./solana-native-receipt.js";
import {
  SOLANA_NATIVE,
  SOLANA_USDC,
} from "../../funding-providers/relay/rehearsal.js";
import {
  allocateFundingObservationInTransaction,
  wakeFundingReconciliationInTransaction,
} from "../persistence/funding-operation-repository.js";
import { tx, type Pool } from "@hunch/infra";
import { assertFundingEvidenceRepairFence } from "./funding-evidence-repair-fence.js";
import { ethers } from "ethers";
import {
  fetchSolanaBlockhash,
  fetchSolanaParsedTransaction,
  parseFinalizedSolanaOwnedTokenChange,
} from "../../services/solana-rpc.js";
import { parseTransactionTransfers } from "../receive/solana-receive-event-scanner.js";

import { isRecord } from "../../lib/type-guards.js";
import type { RelayReferenceCodec } from "../../funding-providers/relay/reference-codec.js";
import {
  fetchEvmBlockHash,
  fetchEvmBlockNumber,
  fetchEvmTransactionReceipt,
} from "../../services/polygon-rpc.js";
import type { AssetRef } from "../domain/types.js";
import { fundingSidecarRuntimeConfig } from "../runtime/sidecar-runtime-config.js";
import {
  classifyOwnedRouteCanonicalDestinationEvents,
  recordOwnedRouteCanonicalDestinationCredit,
  type OwnedRouteCanonicalDestinationEvent,
} from "./owned-route-destination-observer.js";

// Use a fingerprint from the committed snapshot. Never require mutable or
// still-unexpired address-book entries to observe an already signed withdrawal.
type WithdrawalProof = {
  fingerprint: string;
  matchesAddress: (address: string) => boolean;
};
export function findWithdrawalOwner(
  meta: unknown,
  mint: string,
  proof: WithdrawalProof,
) {
  if (!isRecord(meta) || !Array.isArray(meta.postTokenBalances)) return null;
  const owners = new Set<string>();
  for (const entry of meta.postTokenBalances) {
    if (
      isRecord(entry) &&
      entry.mint === mint &&
      typeof entry.owner === "string" &&
      /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(entry.owner) &&
      proof.matchesAddress(entry.owner)
    )
      owners.add(entry.owner);
  }
  return owners.size === 1 ? [...owners][0] : null;
}

export async function observeSolanaRelayCredit(
  input: Readonly<{
    asset: AssetRef;
    destinationAddress: string;
    withdrawal?: WithdrawalProof;
    transactionHashes: readonly string[];
    now: Date;
  }>,
  rpc = {
    transaction: fetchSolanaParsedTransaction,
    blockhash: fetchSolanaBlockhash,
  },
): Promise<OwnedRouteCanonicalDestinationEvent[]> {
  const { asset } = input;
  const config = fundingSidecarRuntimeConfig;
  const native =
    asset.assetId === SOLANA_NATIVE &&
    asset.decimals === 9 &&
    !input.withdrawal;
  if (
    asset.networkId !== "solana:mainnet" ||
    (!native &&
      ((asset.assetId !== config.solanaUsdcMint && asset.assetId !== CASH) ||
        asset.decimals !== 6))
  )
    return [];
  const network = {
    rpcUrls: [...config.solanaRpcUrls],
    timeoutMs: config.solanaRpcTimeoutMs,
  };
  const events: OwnedRouteCanonicalDestinationEvent[] = [];
  for (const transactionHash of new Set(input.transactionHashes)) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(transactionHash)) continue;
    const receipt = await rpc.transaction({
      ...network,
      signature: transactionHash,
      // Relay can settle on Solana v1. This is a finalized, parsed receipt
      // read only; version support for signing or submission is unchanged.
      maxSupportedTransactionVersion: 1,
      maxAttempts: 1,
    });
    if (
      !isRecord(receipt) ||
      !isRecord(receipt.transaction) ||
      !Array.isArray(receipt.transaction.signatures) ||
      receipt.transaction.signatures[0] !== transactionHash
    )
      continue;
    const destinationAddress = input.withdrawal
      ? findWithdrawalOwner(receipt.meta, asset.assetId, input.withdrawal)
      : input.destinationAddress;
    if (!destinationAddress) continue;
    const lamports =
      native &&
      networkCreditLamports(destinationAddress, transactionHash, receipt);
    const delta = native
      ? lamports &&
        Number.isSafeInteger(receipt.slot) &&
        Number(receipt.slot) > 0
        ? { raw: lamports.toString(), slot: String(receipt.slot) }
        : null
      : parseFinalizedSolanaOwnedTokenChange(receipt, {
          owner: destinationAddress,
          mint: asset.assetId,
          decimals: asset.decimals,
        });
    if (!delta || BigInt(delta.raw) <= 0n) continue;
    const transfers = parseTransactionTransfers(receipt, {
      variant: { asset, destinationAddress },
    });
    if (
      !transfers?.length ||
      transfers.reduce((sum, t) => sum + t.rawAmount, 0n) !== BigInt(delta.raw)
    )
      continue;
    const blockHash = await rpc.blockhash({
      ...network,
      slot: BigInt(delta.slot),
    });
    if (!blockHash) continue;
    for (const transfer of transfers)
      events.push({
        networkId: asset.networkId,
        asset,
        destinationAddress,
        sourceAddress: transfer.sourceAddress,
        transactionHash,
        rawAmount: transfer.rawAmount.toString(),
        eventIndex: transfer.eventIndex,
        blockHash,
        ledgerHeight: delta.slot,
        observedAt: input.now,
      });
  }
  return events;
}

const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const DEFAULT_RPC = {
  receipt: fetchEvmTransactionReceipt,
  blockNumber: fetchEvmBlockNumber,
  blockHash: fetchEvmBlockHash,
};

/** Read exact provider destination receipts, not an aggregate balance delta.
 * A different leg, expired quote, or competing route cannot hide a transfer
 * already made. The canonical allocator still decides ownership exactly once.
 */
export async function observeRelayErc20DestinationReceipts(
  input: Readonly<{
    asset: AssetRef;
    destinationAddress: string;
    withdrawal?: WithdrawalProof;
    transactionHashes: readonly string[];
    now: Date;
  }>,
  rpc = DEFAULT_RPC,
): Promise<readonly OwnedRouteCanonicalDestinationEvent[]> {
  if (input.asset.networkId === "solana:mainnet")
    return observeSolanaRelayCredit(input);
  const config = fundingSidecarRuntimeConfig;
  const network =
    input.asset.networkId === "evm:137"
      ? { rpcUrl: config.polygonRpcUrl, timeoutMs: config.polygonRpcTimeoutMs }
      : input.asset.networkId === "evm:8453"
        ? { rpcUrl: config.baseRpcUrl, timeoutMs: config.baseRpcTimeoutMs }
        : null;
  // Native and other-network routes retain their existing observers.
  if (!network || !ethers.isAddress(input.asset.assetId)) return [];
  const recipient = input.withdrawal
    ? null
    : ethers.getAddress(input.destinationAddress).toLowerCase();
  const events: OwnedRouteCanonicalDestinationEvent[] = [];
  for (const transactionHash of new Set(input.transactionHashes)) {
    if (!/^0x[\da-f]{64}$/iu.test(transactionHash)) continue;
    const receipt = await rpc.receipt({
      ...network,
      transactionHash,
      maxAttempts: 1,
    });
    if (!receipt?.succeeded) continue;
    const [head, canonicalHash] = await Promise.all([
      rpc.blockNumber({ ...network, bypassCache: true }),
      rpc.blockHash({
        ...network,
        blockNumber: receipt.blockNumber,
        maxAttempts: 1,
      }),
    ]);
    // Same two-block threshold as the canonical EVM receive scanner.
    if (
      head < BigInt(receipt.blockNumber) + 1n ||
      canonicalHash !== receipt.blockHash
    )
      continue;
    for (const log of receipt.logs) {
      const sourceTopic = log.topics[1];
      const destinationTopic = log.topics[2];
      if (
        !sourceTopic ||
        !destinationTopic ||
        log.address.toLowerCase() !== input.asset.assetId.toLowerCase() ||
        log.topics.length !== 3 ||
        log.topics[0] !== TRANSFER_TOPIC ||
        log.logIndex == null ||
        !Number.isSafeInteger(log.logIndex) ||
        log.logIndex < 0 ||
        !/^0x[\da-f]{64}$/iu.test(log.data) ||
        !log.topics
          .slice(1)
          .every((topic) => /^0x0{24}[\da-f]{40}$/iu.test(topic))
      )
        continue;
      const destinationAddress = ethers.getAddress(
        `0x${destinationTopic.slice(-40)}`,
      );
      const rawAmount = BigInt(log.data);
      if (
        rawAmount <= 0n ||
        (input.withdrawal
          ? !input.withdrawal.matchesAddress(destinationAddress)
          : destinationAddress.toLowerCase() !== recipient)
      )
        continue;
      events.push({
        networkId: input.asset.networkId,
        asset: input.asset,
        destinationAddress,
        sourceAddress: ethers.getAddress(`0x${sourceTopic.slice(-40)}`),
        rawAmount: rawAmount.toString(),
        transactionHash,
        eventIndex: String(log.logIndex),
        ledgerHeight: String(receipt.blockNumber),
        blockHash: receipt.blockHash,
        observedAt: input.now,
      });
    }
  }
  return events;
}

export async function reconcileRelayDestinationReceipts(
  pool: Pool,
  input: Readonly<{
    operationId: string;
    segmentId: string;
    transactionHashes: readonly string[];
    now: Date;
    referenceCodec: Pick<RelayReferenceCodec, "fingerprint">;
    withdrawalCodec?: Pick<RelayReferenceCodec, "fingerprint">;
    sourceHashes?: readonly string[];
    refund?: boolean;
  }>,
  observe = observeRelayErc20DestinationReceipts,
): Promise<void> {
  if (input.transactionHashes.length === 0) return;
  const { rows } = await pool.query<{
    user_id: string;
    route_key: string | null;
    destination_target_snapshot: unknown;
  }>(
    `select user_id, destination_target_snapshot, support_metadata->>'routeId' as route_key from funding_operations
      where id = $1::uuid and plan_kind in ('wallet_route', 'composite_route')`,
    [input.operationId],
  );
  const row = rows[0];
  const target = row?.destination_target_snapshot;
  if (!row || !isRecord(target)) return;
  const recipient =
    target.kind === "external_recipient" && isRecord(target.recipient)
      ? target.recipient
      : null;
  const codec = input.withdrawalCodec;
  const fingerprint = recipient?.addressFingerprint;
  const withdrawal: WithdrawalProof | undefined =
    codec &&
    typeof fingerprint === "string" &&
    recipient?.accountId === row.user_id &&
    typeof recipient.networkId === "string"
      ? {
          fingerprint,
          matchesAddress: (address) =>
            codec.fingerprint(address) === fingerprint,
        }
      : undefined;
  if (row.route_key === "solana-sol-to-solana-usdc") {
    const route = RELAY_ROUTE_SPECS[row.route_key];
    const location = isRecord(target.location) ? target.location : null;
    const owner =
      location && isRecord(location.details) ? location.details.address : null;
    if (
      route &&
      target.kind === "owned_location" &&
      typeof owner === "string" &&
      owner
    )
      await reconcileSolanaConversion(
        pool,
        input,
        { kind: "world", owner },
        route,
        observe,
      );
    return;
  }
  if (input.refund && !withdrawal) return;
  if (withdrawal) {
    const route = Object.values(RELAY_ROUTE_SPECS).find(
      (spec) =>
        spec.source.assetId === CASH &&
        spec.destination.networkId === recipient?.networkId &&
        isRecord(recipient?.asset) &&
        recipient.asset.networkId === spec.destination.networkId &&
        recipient.asset.decimals === spec.destination.decimals &&
        typeof recipient.asset.assetId === "string" &&
        sameAsset(
          { ...spec.destination, assetId: recipient.asset.assetId },
          spec.destination,
        ),
    );
    if (route)
      await reconcileSolanaConversion(
        pool,
        input,
        { kind: "withdrawal", proof: withdrawal },
        route,
        observe,
      );
    return;
  }
  const location = isRecord(target.location) ? target.location : null;
  const asset = location?.asset;
  const details = location?.details;
  if (
    !isRecord(asset) ||
    !isRecord(details) ||
    typeof asset.networkId !== "string" ||
    typeof asset.assetId !== "string" ||
    typeof asset.decimals !== "number" ||
    typeof details.address !== "string"
  )
    return;
  const events = await observe({
    asset: {
      networkId: asset.networkId,
      assetId: asset.assetId,
      decimals: asset.decimals,
    },
    destinationAddress: details.address,
    transactionHashes: input.transactionHashes,
    now: input.now,
  });
  if (!events.length) return;
  await tx(pool, async (client) => {
    await assertFundingEvidenceRepairFence(client, input.operationId);
    const matches = await classifyOwnedRouteCanonicalDestinationEvents(client, {
      events,
      userId: row.user_id,
      referenceCodec: input.referenceCodec,
    });
    for (const event of events) {
      const match = matches.get(
        [event.networkId, event.transactionHash, event.eventIndex].join(":"),
      );
      if (
        match?.kind !== "internal" ||
        match.operationId !== input.operationId ||
        match.segmentId !== input.segmentId
      )
        continue;
      await recordOwnedRouteCanonicalDestinationCredit(client, {
        event,
        match,
        now: input.now,
      });
    }
  });
}

// A provider's success and refund can both deliver USDC to the same address.
// Bind either outcome to one finalized deposit and a distinct canonical credit.
async function reconcileSolanaConversion(
  pool: Pool,
  input: Parameters<typeof reconcileRelayDestinationReceipts>[1],
  targetBinding:
    | { kind: "world"; owner: string }
    | { kind: "withdrawal"; proof: WithdrawalProof },
  route: (typeof RELAY_ROUTE_SPECS)[string],
  observe = observeRelayErc20DestinationReceipts,
) {
  const [origin] = input.sourceHashes ?? [],
    [destination] = input.transactionHashes;
  if (
    !origin ||
    !destination ||
    origin === destination ||
    input.sourceHashes?.length !== 1 ||
    input.transactionHashes.length !== 1
  )
    return;
  const status = input.refund ? "refund" : "success";
  const withdrawal =
    targetBinding.kind === "withdrawal" ? targetBinding.proof : undefined;
  const targetMatches = (address: string) =>
    targetBinding.kind === "world"
      ? targetBinding.owner === address
      : targetBinding.proof.matchesAddress(address);
  const values = [
    input.operationId,
    input.segmentId,
    route.source.assetId,
    route.destination.assetId,
    origin,
    status,
    input.referenceCodec.fingerprint(origin),
    input.referenceCodec.fingerprint(destination),
    targetBinding.kind === "world"
      ? targetBinding.owner
      : targetBinding.proof.fingerprint,
    route.routeId,
    route.destination.networkId,
    route.source.decimals.toString(),
  ];
  const query = `select fs.refund_location_snapshot #>> '{details,address}' as refund_wallet,
    fs.quoted_input->>'raw' as input_raw,fs.quoted_min_output->>'raw' as minimum_raw
    from funding_operations fo
    join funding_operation_segments fs on fs.operation_id=fo.id and fs.id=$2 and fs.provider_id='relay'
    join funding_operation_steps st on st.operation_id=fo.id and st.segment_id=fs.id and st.executor_id='wallet_profile_svm_v1'
    join funding_step_receipt_observations rc on rc.operation_id=fo.id and rc.step_id=st.id
    where fo.id=$1 and fo.plan_kind='wallet_route'
      and fo.support_metadata->>'routeId'=$10
      and ((fo.purpose='withdrawal' and $12::text='6'
        and fo.external_recipient_id::text=fo.destination_target_snapshot #>> '{recipient,recipientId}'
        and fo.destination_target_snapshot #>> '{recipient,addressFingerprint}'=$9
        and fo.destination_target_snapshot #>> '{recipient,networkId}'=$11
        and funding_account_identifier_equal($11,fo.destination_target_snapshot #>> '{recipient,asset,assetId}',$4))
       or (fo.purpose='convert_asset' and $12::text='9' and fo.venue_id='world'
        and fo.external_recipient_id is null
        and fo.destination_target_snapshot #>> '{location,details,address}'=$9
        and fo.destination_target_snapshot #>> '{location,asset,assetId}'=$4
        and fo.destination_target_snapshot #>> '{location,asset,networkId}'=$11
        and fs.refund_location_snapshot #>> '{details,address}'=$9))
      and fs.quoted_input #>> '{asset,assetId}'=$3
      and funding_account_identifier_equal($11,fs.quoted_min_output #>> '{asset,assetId}',$4)
      and fs.quoted_input #>> '{asset,networkId}'='solana:mainnet'
      and fs.quoted_min_output #>> '{asset,networkId}'=$11
      and fs.quoted_input #>> '{asset,decimals}'=$12 and fs.quoted_min_output #>> '{asset,decimals}'='6'
      and fs.refund_location_snapshot #>> '{details,address}'=fo.source_snapshot #>> '{source,location,details,address}'
      and fs.refund_location_snapshot #>> '{details,address}'=fs.source_snapshot #>> '{location,details,address}'
      and rc.canonical and rc.action_match and rc.status='finalized' and rc.finalized_at is not null
      and rc.evidence->>'transactionSignature'=$5
      and fs.raw_status=$6 and fs.support_metadata->'relayTransactionReferenceFingerprints' ? $7
      and fs.support_metadata->'relayTransactionReferenceFingerprints' ? $8
      and not exists(select 1 from funding_observations credited
        where credited.operation_id=fo.id and credited.segment_id=fs.id
        and credited.kind in ('refund_credit','destination_credit') and credited.canonical)
    limit 2`;

  const snapshot = await pool.query<{
    refund_wallet: string;
    input_raw: string;
    minimum_raw: string;
  }>(query, values);
  const target = snapshot.rows[0];
  if (
    snapshot.rowCount !== 1 ||
    !target?.refund_wallet ||
    (route.destination.networkId === "solana:mainnet" &&
      !targetMatches(target.refund_wallet))
  )
    return;
  // The committed Relay order allows a source-chain refund OR a
  // destination-chain refund. The second can be USDC.e, not pUSD.
  const destinationRefund =
    input.refund &&
    route.solanaDirectDestination &&
    ethers.isHexString(destination, 32);
  const sourceRefund = input.refund && !destinationRefund;
  const tokens: AssetRef[] =
    destinationRefund && route.solanaDirectDestination
      ? [
          {
            ...route.destination,
            assetId: route.solanaDirectDestination.destinationRefundCurrency,
          },
        ]
      : sourceRefund
        ? [
            route.source,
            { assetId: SOLANA_USDC, networkId: "solana:mainnet", decimals: 6 },
          ]
        : [route.destination];
  const events = (
    await Promise.all(
      tokens.map((asset) =>
        observe({
          asset,
          destinationAddress:
            sourceRefund || !withdrawal ? target.refund_wallet : "",
          withdrawal: sourceRefund ? undefined : withdrawal,
          transactionHashes: [destination],
          now: input.now,
        }),
      ),
    )
  ).flat();
  const event = events[0];
  if (
    events.length !== 1 ||
    !event ||
    event.transactionHash !== destination ||
    !tokens.some(
      (t) =>
        t.networkId === event.networkId &&
        event.asset.networkId === event.networkId &&
        t.assetId === event.asset.assetId &&
        t.decimals === event.asset.decimals,
    ) ||
    event.sourceAddress === event.destinationAddress
  )
    return;
  if (
    sourceRefund
      ? event.destinationAddress !== target.refund_wallet
      : !targetMatches(event.destinationAddress)
  )
    return;
  const amount = BigInt(event.rawAmount);
  if (amount <= 0n || (!input.refund && amount < BigInt(target.minimum_raw)))
    return;
  await tx(pool, async (client) => {
    await assertFundingEvidenceRepairFence(client, input.operationId);
    // Re-check the immutable target, source receipt and latest provider state under lock.
    const locked = await client.query(query + " for update of fs,rc", values);
    if (
      locked.rowCount !== 1 ||
      locked.rows[0].refund_wallet !== target.refund_wallet
    )
      return;
    const partialRefund =
      !!input.refund &&
      (event.asset.assetId !== route.source.assetId ||
        amount !== BigInt(target.input_raw));
    await allocateFundingObservationInTransaction(client, {
      operationId: input.operationId,
      segmentId: input.segmentId,
      kind: input.refund ? "refund_credit" : "destination_credit",
      networkId: event.networkId,
      assetId: event.asset.assetId,
      assetDecimals: event.asset.decimals,
      txHash: destination,
      eventIndex: event.eventIndex,
      fromAddress: event.sourceAddress,
      toAddress: event.destinationAddress,
      rawAmount: event.rawAmount,
      observedAt: event.observedAt,
      ledgerHeight: event.ledgerHeight,
      blockHash: event.blockHash,
      finalityStatus: "finalized",
      finalizedAt: input.now,
      metadata: {
        observerId: withdrawal
          ? "relay_solana_withdrawal_v1"
          : "relay_world_sol_v1",
        partialRefund,
      },
    });
    await wakeFundingReconciliationInTransaction(client, {
      operationId: input.operationId,
      dueAt: input.now,
      priority: 10,
      wakeDuringLease: false,
    });
  });
}
