import {
  parsedReceipt,
  networkCreditLamports,
} from "../funding/reconciliation/solana-native-receipt.js";
import { SOLANA_MAINNET_CAIP2 } from "../lib/chain-identifiers.js";
import bs58 from "bs58";
import type { SvmTransactionAction } from "../funding/domain/types.js";
import { createHash } from "node:crypto";
import { tx, type Pool } from "@hunch/infra";
import { z } from "zod";
import {
  decryptCredentialsString,
  encryptCredentialsString,
  getCredentialsEncryptionKey,
} from "../lib/credentials-encryption.js";
import {
  parseFinalizedSolanaOwnedTokenChange,
  fetchSolanaParsedTransaction,
  fetchSolanaFinalizedBlockHeight,
  fetchSolanaSignatureReceiptStatus,
} from "../services/solana-rpc.js";
import { RelayClient } from "../funding-providers/relay/client.js";
import {
  RELAY_SOLANA_CHAIN_ID,
  SOLANA_NATIVE,
} from "../funding-providers/relay/rehearsal.js";
import { ensure, signature } from "./trade-contract.js";
import {
  tradeStore,
  lockWorldSources,
  lockWorldPrincipal,
  worldReservedBalances,
  type Scope,
} from "./trade-store.js";

export function paymentKey(s: Scope, executionKey: string) {
  return createHash("sha256")
    .update(JSON.stringify([s.userId, s.wallet, executionKey]))
    .digest("hex");
}
const depositInstruction = z.object({
  programId: z.string(),
  accounts: z.array(z.string()),
  data: z.string(),
});
const protectedPayment = z.object({
  walletId: z.string().min(1),
  external: z
    .object({ signature, lastValidBlockHeight: z.number().int().positive() })
    .optional(),
  requestId: z.string().regex(/^0x[0-9a-f]{64}$/i),
  instructionHash: z.string().length(64),
});
export function instructionHash(ix: z.infer<typeof depositInstruction>) {
  return createHash("sha256")
    .update(JSON.stringify([ix.programId, ix.accounts, ix.data]))
    .digest("hex");
}
// Bind the unique order bytes and all deposit accounts. Privy may change
// the fee payer, so match the instruction, not the transaction message.
export function protectNetworkReference(
  requestId: string,
  action: SvmTransactionAction,
  walletId: string,
) {
  const deposit = action.instructions[0];
  ensure(
    deposit &&
      deposit.dataEncoding === "hex" &&
      action.instructions.length === 1,
    "invalid_reference",
  );
  const proof = protectedPayment.parse({
    walletId,
    requestId,
    instructionHash: instructionHash({
      programId: deposit.programId,
      accounts: deposit.accounts.map((k) => k.address),
      data: bs58.encode(Buffer.from(deposit.data, "hex")),
    }),
  });
  return encryptCredentialsString(
    "world-network:" + JSON.stringify(proof),
    getCredentialsEncryptionKey(),
  );
}
function readNetworkReference(ciphertext: string) {
  const ref = decryptCredentialsString(
    ciphertext,
    getCredentialsEncryptionKey(),
  );
  ensure(ref.startsWith("world-network:"), "invalid_reference");
  return protectedPayment.parse(JSON.parse(ref.slice("world-network:".length)));
}

export function bindExternalDispatch(
  ciphertext: string,
  wallet: string,
  external: NonNullable<z.infer<typeof protectedPayment>["external"]>,
) {
  const proof = readNetworkReference(ciphertext);
  ensure(!proof.external && proof.walletId === wallet, "invalid_reference");
  return encryptCredentialsString(
    "world-network:" +
      JSON.stringify(protectedPayment.parse({ ...proof, external })),
    getCredentialsEncryptionKey(),
  );
}

export type Payment = {
  payment_key: string;
  wallet_address: string;
  source_mint: string;
  source_raw: string;
  minimum_lamports: string;
  request_ciphertext: string;
  source_signature: string | null;
  refund_mint?: string | null;
  dispatch_started_at?: Date | null;
  payment_state:
    | "pending"
    | "confirmed"
    | "failed"
    | "refunded"
    | "partial_refund";
};
export async function beginNetworkPayment(
  db: Pool,
  s: Scope,
  key: string,
  ref: string,
  mint: string,
  amount: string,
  minimum: string,
  budget: { input: bigint; lamports: bigint; fee: bigint; revision: string },
  dispatchDeadline: Date,
) {
  return tx(db, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      "world:" + s.wallet,
    ]);
    await lockWorldPrincipal(client, s);
    const sources = await lockWorldSources(client, s, [mint, SOLANA_NATIVE]);
    const source = sources.find((v) => v.assetId === mint);
    const native = sources.find((v) => v.assetId === SOLANA_NATIVE);
    ensure(source && native && source !== native, "network_check_required");
    ensure(
      (await tradeStore(db).revision(s, client)) === budget.revision,
      "world_budget_changed",
    );
    const held = await worldReservedBalances(s, [mint, SOLANA_NATIVE], client);
    ensure(budget.input - held(mint) >= BigInt(amount), "insufficient_balance");
    ensure(
      budget.lamports - held(SOLANA_NATIVE) >= budget.fee,
      "insufficient_gas",
    );
    const claimed = await client.query(
      `insert into world_network_payments
    (payment_key,user_id,wallet_address,request_ciphertext,source_mint,source_raw,minimum_lamports,source_location_id,native_location_id,fee_lamports,dispatch_deadline)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict do nothing returning payment_key`,
      [
        paymentKey(s, key),
        s.userId,
        s.wallet,
        ref,
        mint,
        amount,
        minimum,
        source.locationId,
        native.locationId,
        budget.fee.toString(),
        dispatchDeadline,
      ],
    );
    ensure(claimed.rowCount === 1, "network_check_required");
  });
}
// The last step before fetch. A crash before this compare-and-set leaves a
// reservation, not a payment that might have reached Privy.
export async function startNetworkDispatch(db: Pool, s: Scope, key: string) {
  await tx(db, async (client) => {
    await lockWorldPrincipal(client, s);
    const started = await client.query(
      `update world_network_payments
    set dispatch_started_at=clock_timestamp(), next_observation_at=now()
    where payment_key=$1 and payment_state='pending' and dispatch_started_at is null
    and dispatch_deadline>clock_timestamp() returning payment_key`,
      [paymentKey(s, key)],
    );
    ensure(started.rowCount === 1, "network_check_required");
  });
}

export async function expireUnsentNetworkPayments(db: Pool) {
  return db.query(`with due_payments as (
    select payment_key from world_network_payments
    where payment_state='pending' and dispatch_started_at is null and dispatch_deadline<=now()
    order by dispatch_deadline limit 16 for update skip locked
  ) update world_network_payments wp set payment_state='failed',resolved_at=now()
    from due_payments where wp.payment_key=due_payments.payment_key
    and wp.dispatch_started_at is null and wp.payment_state='pending' and wp.source_signature is null`);
}

export async function findNetworkPayment(db: Pool, s: Scope, key?: string) {
  const result = await db.query<Payment>(
    `select * from world_network_payments
    where wallet_address=$1 and user_id=$2 and
    ${key ? "payment_key=$3" : "payment_state='pending'"} limit 1`,
    [s.wallet, s.userId, ...(key ? [paymentKey(s, key)] : [])],
  );
  return result.rows[0];
}
export async function refuseNetworkPayment(db: Pool, s: Scope, key: string) {
  return releaseUnseenPayment(db, paymentKey(s, key));
}
async function releaseUnseenPayment(db: Pool, id: string) {
  await db.query(
    `update world_network_payments set payment_state='failed',resolved_at=now()
      where payment_key=$1 and payment_state='pending' and source_signature is null`,
    [id],
  );
}

export async function recordNetworkSignature(
  db: Pool,
  s: Scope,
  key: string,
  tx: string,
) {
  return rememberSource(db, paymentKey(s, key), tx);
}
async function rememberSource(db: Pool, id: string, tx: string) {
  await db.query(
    "update world_network_payments set source_signature=$2 where payment_key=$1 and source_signature is null and payment_state='pending' and dispatch_started_at is not null",
    [id, signature.parse(tx)],
  );
}

export function hasNetworkCredit(row: Payment, id: string, receipt: unknown) {
  const credit = networkCreditLamports(row.wallet_address, id, receipt);
  return credit !== false && credit >= BigInt(row.minimum_lamports);
}
type NetworkStatus = Awaited<ReturnType<RelayClient["status"]>>;

// An expired blockhash alone says nothing about a previous dispatch. Release
// only when Relay is still missing the deposit AND history and a second
// finalized read agree. An unavailable provider leaves the reservation intact.
export async function absentExternalDeposit(
  requestId: string,
  status: NetworkStatus,
  lastValidBlockHeight: number,
  finalizedHeight: () => Promise<number>,
  history: () => Promise<{ confirmationStatus: string } | null>,
  readAgain: () => Promise<unknown>,
  remember: () => Promise<void>,
) {
  if (
    (status.requestId != null && status.requestId !== requestId) ||
    [status.originChainId, status.destinationChainId].some(
      (id) => id != null && id !== RELAY_SOLANA_CHAIN_ID,
    ) ||
    status.status !== "waiting" ||
    status.inTxHashes?.length ||
    status.txHashes?.length
  )
    return false;
  if ((await finalizedHeight()) <= lastValidBlockHeight) return false;
  const observed = await history();
  if (observed !== null) {
    if (
      observed.confirmationStatus === "confirmed" ||
      observed.confirmationStatus === "finalized"
    )
      await remember();
    return false;
  }
  if ((await readAgain()) === null) return true;
  await remember();
  return false;
}
function matchesDeposit(instructions: unknown[], expectedHash: string) {
  return (
    instructions.filter((value) => {
      const ix = depositInstruction.safeParse(value);
      return ix.success && instructionHash(ix.data) === expectedHash;
    }).length === 1
  );
}
export async function inspectNetworkSettlement(
  row: Payment,
  proof: Pick<
    z.infer<typeof protectedPayment>,
    "requestId" | "instructionHash"
  >,
  status: NetworkStatus,
  read: (id: string) => Promise<unknown>,
) {
  if (
    (status.requestId != null && status.requestId !== proof.requestId) ||
    [status.originChainId, status.destinationChainId].some(
      (id) => id != null && id !== RELAY_SOLANA_CHAIN_ID,
    ) ||
    status.inTxHashes?.length !== 1 ||
    status.txHashes?.length !== 1 ||
    !["success", "refund"].includes(status.status)
  )
    return null;
  const source = signature.parse(status.inTxHashes[0]),
    destination = signature.parse(status.txHashes[0]);
  if (
    source === destination ||
    (row.source_signature && source !== row.source_signature)
  )
    return null;
  const [sent, credit] = await Promise.all([read(source), read(destination)]);
  const asset = {
    owner: row.wallet_address,
    mint: row.source_mint,
    decimals: 6,
  };
  const txInfo = parsedReceipt.safeParse(sent).data?.transaction;
  if (
    txInfo?.signatures[0] !== source ||
    !matchesDeposit(txInfo.message.instructions, proof.instructionHash) ||
    parseFinalizedSolanaOwnedTokenChange(sent, asset)?.raw !==
      "-" + row.source_raw
  )
    return null;
  if (status.status === "success" && hasNetworkCredit(row, destination, credit))
    return { source, destination, state: "confirmed" } as const;
  if (
    status.status !== "refund" ||
    parsedReceipt.safeParse(credit).data?.transaction.signatures[0] !==
      destination
  )
    return null;
  const native = networkCreditLamports(row.wallet_address, destination, credit);
  const tokens = BigInt(
    parseFinalizedSolanaOwnedTokenChange(credit, asset)?.raw ?? "0",
  );
  if (native && tokens <= 0n)
    return {
      source,
      destination,
      state:
        native >= BigInt(row.minimum_lamports) ? "refunded" : "partial_refund",
      refundRaw: native.toString(),
      refundMint: SOLANA_NATIVE,
    } as const;
  if (!native && tokens > 0n && tokens <= BigInt(row.source_raw))
    return {
      source,
      destination,
      state: tokens === BigInt(row.source_raw) ? "refunded" : "partial_refund",
      refundRaw: tokens.toString(),
      refundMint: row.source_mint,
    } as const;
  return null;
}

type NetworkResolution =
  | NonNullable<Awaited<ReturnType<typeof inspectNetworkSettlement>>>
  | { state: "failed"; source: string; destination: null };

export async function finishNetworkPayment(
  db: Pool,
  row: Payment,
  resolution: NetworkResolution,
) {
  await tx(db, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      "world:" + row.wallet_address,
    ]);
    const updated = await client.query(
      `update world_network_payments set source_signature=$2,destination_signature=$3,
      payment_state=$4,resolved_at=now(),refund_raw=$5,refund_mint=$6 where payment_key=$1 and payment_state='pending'
      and (source_signature is null or source_signature=$2)`,
      [
        row.payment_key,
        resolution.source,
        resolution.destination,
        resolution.state,
        "refundRaw" in resolution ? resolution.refundRaw : null,
        "refundMint" in resolution ? resolution.refundMint : null,
      ],
    );
    if (updated.rowCount)
      await client.query(
        `insert into world_wallet_sync(wallet_address) values($1) on conflict(wallet_address)
       do update set sync_revision=excluded.sync_revision,updated_at=now()`,
        [row.wallet_address],
      );
  });
}

export function findPrivySource(
  records: unknown[],
  walletId: string,
  key: string,
) {
  const record = z.object({
    wallet_id: z.literal(walletId),
    reference_id: z.literal(key),
    caip2: z.literal(SOLANA_MAINNET_CAIP2),
    transaction_hash: signature.nullable(),
    status: z.string(),
  });
  if (records.length !== 1) return null;
  return record.safeParse(records[0]).data ?? null;
}

/** Relay can deliver the SOL credit in a v1 transaction even for a v0 deposit.
 * This version ceiling applies only to finalized receipt reads. */
export function readNetworkReceipt(
  rpc: { rpcUrls: string[]; timeoutMs: number },
  signature: string,
  fetchReceipt = fetchSolanaParsedTransaction,
) {
  return fetchReceipt({
    ...rpc,
    signature,
    totalTimeoutMs: 3000,
    maxSupportedTransactionVersion: 1,
  });
}

export async function recoverNetworkPayments(
  db: Pool,
  rpc: { rpcUrls: string[]; timeoutMs: number },
) {
  await expireUnsentNetworkPayments(db);
  const page = await db.query<Payment>(`with candidates as (
    select payment_key from world_network_payments where payment_state='pending'
      and dispatch_started_at is not null and next_observation_at<=now() order by next_observation_at,payment_key limit 4 for update skip locked
    ) update world_network_payments wp set next_observation_at=now()+
      case when created_at<now()-interval '1 hour' then interval '10 minutes' else interval '10 seconds' end
      from candidates where wp.payment_key=candidates.payment_key returning wp.*`);
  if (!page.rowCount) return 0;
  const client = new RelayClient({ apiKey: process.env.RELAY_API_KEY ?? "" });
  const read = (id: string) => readNetworkReceipt(rpc, id);
  const results = await Promise.allSettled(
    page.rows.map(async (row) => {
      const proof = readNetworkReference(row.request_ciphertext);
      const previouslySeen = !!row.source_signature;
      // Unlike Privy, a sign-only wallet gives us the exact signature
      // before dispatch. It survives a transport timeout or process crash.
      if (proof.external) {
        ensure(
          proof.walletId === row.wallet_address &&
            (!row.source_signature ||
              row.source_signature === proof.external.signature),
          "invalid_reference",
        );
        row.source_signature = proof.external.signature;
      } else if (!row.source_signature) {
        // Lookup can only supply a candidate locator. Chain evidence still has
        // to match the instruction signed for this exact Relay deposit.
        const { listPrivyTransactionsByReference } =
          await import("../services/privy-transactions.js");
        const records = await listPrivyTransactionsByReference({
          referenceId: row.payment_key,
          signal: AbortSignal.timeout(2500),
        }).catch(() => []);
        const record = findPrivySource(
          records,
          proof.walletId,
          row.payment_key,
        );
        if (record?.transaction_hash)
          row.source_signature = record.transaction_hash;
      }
      // A finalized failure is not ambiguous, even if the solver has never
      // observed the failed deposit. Never infer failure from a missing tx.
      let relayStatus: NetworkStatus | undefined;
      if (row.source_signature) {
        const receipt = await read(row.source_signature);
        const failed = z
          .object({
            transaction: z.object({
              signatures: z.array(z.string()),
              message: z.object({ instructions: z.array(z.unknown()) }),
            }),
            meta: z.object({
              err: z.union([z.string(), z.object({}).passthrough()]),
            }),
          })
          .safeParse(receipt);
        if (
          failed.success &&
          failed.data.transaction.signatures[0] === row.source_signature &&
          matchesDeposit(
            failed.data.transaction.message.instructions,
            proof.instructionHash,
          )
        ) {
          await finishNetworkPayment(db, row, {
            state: "failed",
            source: row.source_signature,
            destination: null,
          });
          return;
        }
        if (proof.external && !previouslySeen && receipt != null) {
          await rememberSource(db, row.payment_key, row.source_signature);
        }
        if (proof.external && !previouslySeen && receipt === null) {
          const source = row.source_signature;
          const pinned = { ...rpc, rpcUrls: rpc.rpcUrls.slice(0, 1) };
          relayStatus = await client.status(proof.requestId);
          if (relayStatus.inTxHashes?.includes(source))
            await rememberSource(db, row.payment_key, source);
          if (
            await absentExternalDeposit(
              proof.requestId,
              relayStatus,
              proof.external.lastValidBlockHeight,
              () => fetchSolanaFinalizedBlockHeight(pinned),
              () =>
                fetchSolanaSignatureReceiptStatus({
                  ...pinned,
                  signature: source,
                }),
              () => readNetworkReceipt(pinned, source),
              () => rememberSource(db, row.payment_key, source),
            )
          ) {
            await releaseUnseenPayment(db, row.payment_key);
            return;
          }
        }
      }
      const settled = await inspectNetworkSettlement(
        row,
        proof,
        relayStatus ?? (await client.status(proof.requestId)),
        read,
      );
      if (settled) await finishNetworkPayment(db, row, settled);
    }),
  );
  return results.filter((r) => r.status === "rejected").length;
}
