import { tx, type Pool } from "@hunch/infra";
import { Interface } from "ethers";
import {
  fetchErc20TransferLogs,
  fetchEvmBlockHash,
  fetchEvmFinalizedBlockNumber,
  fetchEvmTransactionByHash,
  fetchEvmTransactionReceipt,
} from "../../services/polygon-rpc.js";
import { isRawAmount } from "../domain/raw-amount.js";
import {
  finishFundingStepAttemptForUserInTransaction,
  resolveAmbiguousProviderFundingStepAttemptForUserInTransaction,
} from "../persistence/funding-evidence-repository.js";
import { assertFundingEvidenceRepairFence } from "../reconciliation/funding-evidence-repair-fence.js";
import {
  POLYMARKET_DIRECT_PUSD,
  POLYMARKET_DIRECT_PUSD_RECOVERY_MS,
  POLYMARKET_PUSD_ASSET,
  isPositiveUint256,
  polymarketDirectPusdCalldata,
} from "../preparation/polymarket-direct-pusd.js";
import { fundingSidecarRuntimeConfig } from "../runtime/sidecar-runtime-config.js";
import type { FundingTransactionReferenceCodec } from "./transaction-reference-codec.js";

type BoundTransfer = Readonly<{
  source: string;
  destination: string;
  raw: string;
  tag: string;
  beforeBlock: string;
}>;

const transferEvent = new Interface([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const rpc = {
  rpcUrl: fundingSidecarRuntimeConfig.polygonRpcUrl,
  timeoutMs: Math.min(fundingSidecarRuntimeConfig.polygonRpcTimeoutMs, 1500),
  maxAttempts: 1,
};

/** Before inclusion, the RPC transaction is useful for identity only. It
 * does not authorize spending or prove a non-broadcast. */
function exactDirectPusdTransaction(
  transaction: Awaited<ReturnType<typeof fetchEvmTransactionByHash>>,
  input: Readonly<{ sender: string; calldata: string }>,
): boolean {
  return (
    transaction !== null &&
    transaction.chainId === 137n &&
    transaction.from.toLowerCase() === input.sender.toLowerCase() &&
    transaction.to?.toLowerCase() === POLYMARKET_PUSD_ASSET.assetId &&
    transaction.value === 0n &&
    transaction.data.toLowerCase() === input.calldata.toLowerCase()
  );
}

/** Recovery is positive-evidence only. An empty log response never authorizes
 * another transfer. A late wallet report can still bind the original hash. */
export async function recoverDirectPusdTransaction(
  transfer: BoundTransfer,
  reads = {
    head: fetchEvmFinalizedBlockNumber,
    logs: fetchErc20TransferLogs,
    transaction: fetchEvmTransactionByHash,
    receipt: fetchEvmTransactionReceipt,
    blockHash: fetchEvmBlockHash,
  },
  hint: string | null = null,
  scanLogWindow = true,
): Promise<string | null> {
  const { source, destination, raw, tag, beforeBlock } = transfer;
  if (
    !isRawAmount(beforeBlock) ||
    !isPositiveUint256(raw) ||
    !/^[0-9a-f]{64}$/.test(tag)
  )
    return null;
  const calldata = polymarketDirectPusdCalldata(destination, raw, tag);
  const first = BigInt(beforeBlock) + 1n;
  const head = await reads.head(rpc);
  if (head < first) return null;
  const expectedLog = transferEvent.encodeEventLog("Transfer", [
    source,
    destination,
    raw,
  ]);
  const hasExactCredit = async (hash: string) => {
    const receipt = await reads.receipt({ ...rpc, transactionHash: hash });
    if (
      !receipt?.succeeded ||
      BigInt(receipt.blockNumber) < first ||
      BigInt(receipt.blockNumber) > head ||
      !receipt.logs.some(
        (log) =>
          log.address.toLowerCase() === POLYMARKET_PUSD_ASSET.assetId &&
          log.data.toLowerCase() === expectedLog.data.toLowerCase() &&
          log.topics.length === expectedLog.topics.length &&
          log.topics.every(
            (topic, index) =>
              topic.toLowerCase() === expectedLog.topics[index]?.toLowerCase(),
          ),
      )
    )
      return false;
    const canonical = await reads.blockHash({
      ...rpc,
      blockNumber: receipt.blockNumber,
    });
    return canonical?.toLowerCase() === receipt.blockHash.toLowerCase();
  };
  if (hint !== null) {
    const matchesHint = async () =>
      (await hasExactCredit(hint)) &&
      exactDirectPusdTransaction(
        await reads.transaction({ ...rpc, transactionHash: hint }),
        { sender: source, calldata },
      );
    if (await matchesHint().catch(() => false)) return hint;
  }
  if (!scanLogWindow) return null;
  // The window covers the entire normal wallet confirmation deadline;
  // paginate the bounded recent block range for RPCs with small log caps.
  const start = head - first >= 2048n ? head - 2047n : first;
  const requests = [];
  for (let from = start; from <= head; from += 512n) {
    requests.push(
      reads.logs({
        ...rpc,
        fromBlock: from,
        toBlock: from + 511n < head ? from + 511n : head,
        contractAddress: POLYMARKET_PUSD_ASSET.assetId,
        sourceAddress: source,
        recipientAddress: destination,
      }),
    );
  }
  const logs = (await Promise.all(requests)).flat();
  const candidates = [
    ...new Set(
      logs
        .filter(
          (log) =>
            log.fromAddress.toLowerCase() === source.toLowerCase() &&
            log.toAddress.toLowerCase() === destination.toLowerCase() &&
            log.rawAmount === BigInt(raw) &&
            log.blockNumber >= start &&
            log.blockNumber <= head,
        )
        .map((log) => log.transactionHash.toLowerCase()),
    ),
  ];
  if (candidates.length > 8) return null;
  const matches = await Promise.all(
    candidates.map(async (hash) => {
      const transaction = await reads.transaction({
        ...rpc,
        transactionHash: hash,
      });
      return exactDirectPusdTransaction(transaction, {
        sender: source,
        calldata,
      }) && (await hasExactCredit(hash))
        ? hash
        : null;
    }),
  );
  const exact = matches.filter((hash): hash is string => hash !== null);
  return exact.length === 1 ? exact[0]! : null;
}

// Failure is a separate, negative chain fact. It never binds a credit reference
// or grants a settlement reservation. Bad/missing hints stay ambiguous.
async function directPusdHintReverted(
  transfer: BoundTransfer,
  hint: string,
): Promise<boolean> {
  const [receipt, transaction] = await Promise.all([
    fetchEvmTransactionReceipt({ ...rpc, transactionHash: hint }),
    fetchEvmTransactionByHash({ ...rpc, transactionHash: hint }),
  ]);
  if (
    !receipt ||
    receipt.succeeded ||
    BigInt(receipt.blockNumber) <= BigInt(transfer.beforeBlock) ||
    !exactDirectPusdTransaction(transaction, {
      sender: transfer.source,
      calldata: polymarketDirectPusdCalldata(
        transfer.destination,
        transfer.raw,
        transfer.tag,
      ),
    })
  )
    return false;
  const [head, canonical] = await Promise.all([
    fetchEvmFinalizedBlockNumber(rpc),
    fetchEvmBlockHash({ ...rpc, blockNumber: receipt.blockNumber }),
  ]);
  return (
    head >= BigInt(receipt.blockNumber) &&
    canonical?.toLowerCase() === receipt.blockHash.toLowerCase()
  );
}

export async function recoverDirectPusdFundingReference(
  pool: Pool,
  operationId: string,
  codec: FundingTransactionReferenceCodec,
  now: Date,
  reported?: Readonly<{
    userId: string;
    stepId: string;
    attemptId: string;
    hash: string;
  }>,
): Promise<boolean> {
  const { rows } = await pool.query<{
    user_id: string;
    step_id: string;
    attempt_id: string;
    wallet_from: string;
    wallet_to: string;
    raw_amount: string;
    transfer_tag: string;
    before_block: string;
    hint_ciphertext: string | null;
    hint_hmac: string | null;
    lookup_key_version: number | null;
    started_at: Date;
  }>(
    `
    select operation_row.user_id, step_row.id as step_id, attempt_row.id as attempt_id,
           step_row.action_validation_result ->> 'signerAddress' as wallet_from,
           step_row.action_validation_result ->> 'expectedDestinationAddress' as wallet_to,
           step_row.action_validation_result ->> 'expectedDestinationRaw' as raw_amount,
           operation_row.support_metadata ->> 'transferTag' as transfer_tag,
           attempt_row.actual_costs ->> 'directPusdBeforeBlockRaw' as before_block,
           attempt_row.receipt_ref_ciphertext as hint_ciphertext,
           attempt_row.receipt_ref_lookup_hmac as hint_hmac,
           attempt_row.lookup_key_version, attempt_row.started_at
      from funding_operations operation_row
      join funding_operation_steps step_row on step_row.operation_id = operation_row.id
      join funding_operation_step_attempts attempt_row on attempt_row.step_id = step_row.id
     where operation_row.id = $1
       and operation_row.support_metadata ->> 'preparationKind' = $2
       and step_row.action_validation_result ->> 'validatorId' = $2
       and attempt_row.outcome in ('started', 'ambiguous')
       and (attempt_row.reference_kind is null
              or attempt_row.reference_kind = 'provider_receipt')
       and (attempt_row.started_at >= $3
            or attempt_row.reference_kind = 'provider_receipt')
       and ($4::uuid is null or (
         operation_row.user_id = $4 and step_row.id = $5::uuid
         and attempt_row.id = $6::uuid
         and attempt_row.reference_kind = 'provider_receipt'
         and attempt_row.receipt_ref_lookup_hmac <> $7
       ))
     order by attempt_row.attempt_number desc
     limit 1
  `,
    [
      operationId,
      POLYMARKET_DIRECT_PUSD,
      new Date(now.getTime() - POLYMARKET_DIRECT_PUSD_RECOVERY_MS),
      reported?.userId ?? null,
      reported?.stepId ?? null,
      reported?.attemptId ?? null,
      reported ? codec.fingerprint(reported.hash) : null,
    ],
  );
  const row = rows[0];
  if (!row) return false;
  const candidateHint =
    row.hint_ciphertext && row.lookup_key_version === codec.keyVersion
      ? codec.decrypt(row.hint_ciphertext)
      : null;
  const hint =
    candidateHint && codec.fingerprint(candidateHint) === row.hint_hmac
      ? candidateHint
      : null;
  const transfer = {
    source: row.wallet_from,
    destination: row.wallet_to,
    raw: row.raw_amount,
    tag: row.transfer_tag,
    beforeBlock: row.before_block,
  };
  const hash = await recoverDirectPusdTransaction(
    transfer,
    undefined,
    reported?.hash ?? hint,
    !reported &&
      now.getTime() - row.started_at.getTime() <
        POLYMARKET_DIRECT_PUSD_RECOVERY_MS,
  );
  const reverted =
    !reported &&
    hash === null &&
    hint !== null &&
    (await directPusdHintReverted(transfer, hint).catch(() => false));
  if (hash === null && !reverted) return false;
  return tx(pool, async (client) => {
    await assertFundingEvidenceRepairFence(client, operationId);
    await client.query(
      "select id from funding_operations where id = $1 for update",
      [operationId],
    );
    // REPORT can attach its provisional hash while RPC is in flight.
    // Read the current tuple while its writers are fenced on the operation.
    const current = (
      await client.query<{
        reference_kind: string | null;
        receipt_ref_lookup_hmac: string | null;
        outcome: string;
      }>(
        `select reference_kind, receipt_ref_lookup_hmac, outcome
         from funding_operation_step_attempts
        where id = $1 and step_id = $2`,
        [row.attempt_id, row.step_id],
      )
    ).rows[0];
    if (
      !current ||
      !["started", "ambiguous"].includes(current.outcome) ||
      (current.reference_kind !== null &&
        current.reference_kind !== "provider_receipt")
    )
      return false;
    const identity = {
      userId: row.user_id,
      operationId,
      stepId: row.step_id,
      attemptId: row.attempt_id,
      now,
    };
    if (hash === null) {
      if (
        current.reference_kind !== "provider_receipt" ||
        current.receipt_ref_lookup_hmac !== row.hint_hmac ||
        !row.hint_hmac
      )
        return false;
      await resolveAmbiguousProviderFundingStepAttemptForUserInTransaction(
        client,
        {
          ...identity,
          providerReferenceLookupHmac: row.hint_hmac,
          resolution: {
            kind: "definitive_failure",
            actualCosts: { reasonCode: "direct_pusd_transfer_reverted" },
          },
        },
      );
      return true;
    }
    const reference = {
      receiptRefCiphertext: codec.encrypt(hash),
      receiptRefLookupHmac: codec.fingerprint(hash),
      lookupKeyVersion: codec.keyVersion,
    };
    if (
      current.reference_kind === "provider_receipt" &&
      current.receipt_ref_lookup_hmac
    ) {
      await resolveAmbiguousProviderFundingStepAttemptForUserInTransaction(
        client,
        {
          ...identity,
          providerReferenceLookupHmac: current.receipt_ref_lookup_hmac,
          resolution: { kind: "transaction", ...reference },
        },
      );
      return true;
    }
    await finishFundingStepAttemptForUserInTransaction(client, {
      ...identity,
      ...reference,
      outcome: "submitted",
      broadcastMayHaveOccurred: true,
      referenceKind: "transaction",
      actualCosts: { directPusdRecoveredFromChain: true },
    });
    return true;
  });
}
