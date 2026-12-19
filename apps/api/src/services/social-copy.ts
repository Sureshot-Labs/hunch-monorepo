import { tx, type Pool } from "@hunch/infra";
import { parsePolymarketAssetContext } from "@hunch/shared";
import { canonicalJsonHash } from "../funding/persistence/canonical.js";
import {
  readLimitlessFundedCopyTerminalStatus,
  wasLimitlessLegacyFundedCopyProvenAbsent,
} from "../funding/persistence/funding-trade-attempt-repository.js";
import {
  verifiedBuyFactsSchema,
  type SocialSourceRef,
  type VerifiedBuyFacts,
} from "../schemas/social-trade.js";
import { readVisibleSocialSource } from "./social-visibility.js";
import { resolveSocialPolicy } from "./social-policy.js";
import { SocialError } from "./social-primitives.js";
import type { PersistedTrade, PreparedTrade } from "./trading-types.js";
import { isRecord } from "../lib/type-guards.js";
import {
  normalizeLimitlessRawTokenId,
  normalizeLimitlessScopedTokenId,
} from "../lib/limitless-token.js";
import type { PolymarketAssetContext } from "@hunch/shared";
import { copyPurchaseIsTimelySql } from "./copy-purchase-timing.js";
import type { LimitlessClobSubmissionContext } from "./limitless-clob-evidence-identity.js";
import { retainLimitlessCopySubmission } from "./limitless-copy-submission.js";
import { appendLimitlessObservedLocatorSql } from "../repos/limitless-observed-locator.js";
import {
  lockLimitlessFokScope,
  readOtherPendingLimitlessFok,
  type LimitlessFokScope,
} from "../repos/limitless-fok-submit-fence.js";

type Db = Pick<Pool, "query">;
type Instrument = VerifiedBuyFacts["instrument"];
type CurrentInstrumentConfig = { limitlessPositionContract?: string };
export type RetainedCopyAttempt = {
  id: string;
  created: boolean;
  attemptToken: string;
  priorSubmissionUncertain: boolean;
  limitlessFokScope?: LimitlessFokScope;
};

/** An exact replay whose existing dispatch must only be observed. */
export class LimitlessCopyAlreadySubmittedError extends SocialError {
  constructor(public readonly copyIdempotencyKey: string) {
    super("limitless_submit_reconciling", 409);
  }
}

export class LimitlessCopyBlockedBeforeSubmissionError extends SocialError {
  constructor() {
    super("limitless_prior_submission_reconciling", 409);
  }
}

const frozenLimitlessFokCopySql = `source_snapshot #>> '{submission,orderType}'='FOK'
  and (source_snapshot #> '{submission,limitlessClob,context}') ? 'collateralFeeModule'`;

/** Read-only check before live depth/allowance checks can misreport a replay. */
export async function inspectDispatchedLimitlessCopy(
  db: Db,
  input: {
    userId: string;
    key: string;
    providerReference: string;
    preparedFingerprint: string;
    walletAddress: string;
    marketSlug: string;
    sourceRef: SocialSourceRef;
  },
): Promise<"none" | "matching" | "not_submitted" | "conflict"> {
  const { rows } = await db.query<{
    matches_replay: boolean;
    execution_outcome: string | null;
  }>(
    `select coalesce(
        provider_reference=$3 and prepared_fingerprint=$4
        and lower(source_snapshot #>> '{submission,walletAddress}')=lower($5)
        and coalesce(source_snapshot #>> '{submission,limitlessProviderMarketSlug}',$6)=$6
        and coalesce(source_thesis_id::text,source_ai_note_id::text)=$7
        and ($8='thesis')=(source_thesis_id is not null), false) as matches_replay,
        source_snapshot #>> '{submission,limitlessExecutionOutcome}' as execution_outcome
      from copy_attributions
      where copier_user_id=$1 and idempotency_key=$2 and submission_started_at is not null
        and provider_reference like 'limitless:clob:8453:%' and ${frozenLimitlessFokCopySql}`,
    [
      input.userId,
      input.key,
      input.providerReference,
      input.preparedFingerprint,
      input.walletAddress,
      input.marketSlug,
      input.sourceRef.id,
      input.sourceRef.kind,
    ],
  );
  const row = rows[0];
  if (!row) return "none";
  if (!row.matches_replay) return "conflict";
  return row.execution_outcome === "not_submitted"
    ? "not_submitted"
    : "matching";
}

/** Adapts an already-validated venue request to the same Copy contract. */
export async function retainClientCopyBeforeSubmission(
  pool: Pool,
  input: {
    sourceRef: SocialSourceRef;
    userId: string;
    walletAddress: string;
    venue: Exclude<Instrument["venue"], "world">;
    marketId: string;
    tokenId: string;
    outcome: "YES" | "NO";
    action: "BUY" | "SELL";
    amount: string;
    idempotencyKey?: string;
    providerReference: string;
    preparedFingerprint: string;
    assetContext?: PolymarketAssetContext;
    orderType?: "FOK" | "FAK" | "GTC" | "GTD" | "market";
    marketAddress?: string;
    positionOwner?: string;
    limitlessPositionContract?: string;
    limitlessClobOrder?: Record<string, unknown>;
    limitlessClobSubmissionContext?: LimitlessClobSubmissionContext;
    limitlessProviderOwnerId?: number;
    limitlessProviderMarketSlug?: string;
    copyExecutionResponseVersion?: 1;
    onRetained?: (attempt: RetainedCopyAttempt) => void;
  },
): Promise<string> {
  const key = input.idempotencyKey ?? input.providerReference;
  const prepared: PreparedTrade = {
    preparedId: input.preparedFingerprint,
    venue: input.venue,
    quote: null,
    authorizationMode: "client_signed_order",
    authorizationRequests: [],
    reconcileKeys: {},
    expiresAt: null,
    venuePayload: {
      assetContext: input.assetContext,
      marketAddress: input.marketAddress,
      positionWalletAddress: input.positionOwner,
      orderPayload: input.limitlessClobOrder,
      submissionContext: input.limitlessClobSubmissionContext,
      ownerId: input.limitlessProviderOwnerId,
      marketSlug: input.limitlessProviderMarketSlug,
    },
    intent: {
      actor: { kind: "web_app", userId: input.userId },
      venue: input.venue,
      sourceRef: input.sourceRef,
      walletAddress: input.walletAddress,
      action: input.action,
      outcome: input.outcome,
      amount: { type: "usd", value: input.amount },
      idempotencyKey: key,
      orderType: input.orderType,
      target: {
        venue: input.venue,
        marketId: input.marketId,
        tokenId: input.tokenId,
        outcome: input.outcome,
        eventId: null,
        venueMarketId: null,
        title: null,
        assetContext: input.assetContext,
      },
    },
  };
  const attempt = await retainCopyBeforeSubmission(pool, {
    prepared,
    providerReference: input.providerReference,
    preparedFingerprint: input.preparedFingerprint,
    limitlessPositionContract: input.limitlessPositionContract,
  });
  try {
    await markCopySubmissionStarted(
      pool,
      input.userId,
      attempt,
      input.copyExecutionResponseVersion,
    );
  } catch (error) {
    if (error instanceof LimitlessCopyBlockedBeforeSubmissionError)
      await markCopyDefinitelyNotBroadcast(pool, input.userId, attempt);
    throw error;
  }
  input.onRetained?.(attempt);
  // An explicit client retry can submit exactly the same economic identity.
  // The unique provider reference/fingerprint above forbids creating another buy.
  return key;
}

export type CopyAttributionStatus = {
  id: string;
  state: "pending" | "confirmed" | "revoked" | "failed";
  sourceRef: SocialSourceRef;
  purchaseRef: { kind: "order" | "execution"; id: string } | null;
  executionStatus?:
    | "pending"
    | "filled"
    | "no_fill"
    | "failed"
    | "not_submitted";
  createdAt: string;
  confirmedAt: string | null;
  updatedAt: string;
};

/** Owner-only recovery, deliberately independent of current social policy/visibility. */
export async function getCopyAttributionStatus(
  db: Db,
  userId: string,
  idempotencyKey: string,
): Promise<CopyAttributionStatus | null> {
  const result = await db.query<{
    id: string;
    state: CopyAttributionStatus["state"];
    source_thesis_id: string | null;
    source_ai_note_id: string | null;
    order_id: string | null;
    execution_id: string | null;
    created_at: Date;
    confirmed_at: Date | null;
    updated_at: Date;
    frozen_limitless: boolean;
    legacy_limitless_fok: boolean;
    submission_started_at: Date | null;
    provider_reference: string;
    token_id: string | null;
    wallet_address: string | null;
    execution_outcome: string | null;
    execution_facts: unknown;
    safe_full_fill: boolean | null;
    requires_verified_fill: boolean;
    instrument: unknown;
    canonical_purchase_key: string | null;
    frozen_order_hash: string | null;
  }>(
    `
    select id,state,source_thesis_id,source_ai_note_id,order_id,execution_id,created_at,confirmed_at,updated_at,
      provider_reference like 'limitless:clob:8453:%'
        and coalesce((${frozenLimitlessFokCopySql}),false) as frozen_limitless,
      source_snapshot #>> '{submission,orderType}'='FOK'
        and not coalesce((${frozenLimitlessFokCopySql}),false) as legacy_limitless_fok,
      submission_started_at, provider_reference,
      source_snapshot #>> '{submission,limitlessClob,order,tokenId}' as token_id,
      source_snapshot #>> '{submission,limitlessClob,order,maker}' as wallet_address,
      source_snapshot #>> '{submission,limitlessExecutionOutcome}' as execution_outcome,
      (source_snapshot #>> '{submission,limitlessSafeFill,orderHash}') =
        (source_snapshot #>> '{submission,limitlessClob,context,orderHash}') as safe_full_fill,
      case when state='confirmed' then execution_facts end as execution_facts,
      coalesce(source_snapshot #>> '{submission,copyExecutionResponseVersion}'='1',false) as requires_verified_fill,
      instrument,canonical_purchase_key,
      source_snapshot #>> '{submission,limitlessClob,context,orderHash}' as frozen_order_hash
    from copy_attributions where copier_user_id=$1 and idempotency_key=$2`,
    [userId, idempotencyKey],
  );
  const row = result.rows[0];
  if (!row) return null;
  const sourceRef: SocialSourceRef | null = row.source_thesis_id
    ? { kind: "thesis", id: row.source_thesis_id }
    : row.source_ai_note_id
      ? { kind: "hunch", id: row.source_ai_note_id }
      : null;
  if (!sourceRef) return null;
  let state = row.state;
  let executionStatus: CopyAttributionStatus["executionStatus"];
  if (row.frozen_limitless) {
    executionStatus =
      row.state === "failed"
        ? row.submission_started_at
          ? "failed"
          : "not_submitted"
        : "pending";
    if (row.submission_started_at && row.execution_outcome === "no_fill")
      executionStatus = "no_fill";
    if (row.execution_outcome === "not_submitted")
      executionStatus = "not_submitted";
    const tokenId =
      row.token_id && normalizeLimitlessScopedTokenId(row.token_id);
    const clientOrderId = row.provider_reference.match(
      /^limitless:clob:8453:([^:]+)$/,
    )?.[1];
    if (
      row.submission_started_at &&
      executionStatus !== "not_submitted" &&
      clientOrderId &&
      tokenId &&
      row.wallet_address
    ) {
      const { rows } = await db.query<{
        status: string;
        verified_buy_state: string | null;
        has_prior_proof: boolean;
      }>(
        `select order_row.status, order_row.verified_buy_state,
          order_row.verified_buy_facts is not null as has_prior_proof from orders order_row
          where order_row.user_id = $1 and order_row.venue = 'limitless'
            and order_row.side = 'BUY' and order_row.order_type = 'FOK'
            and lower(order_row.wallet_address) = lower($3)
            and order_row.token_id in ($4, $5)
            and coalesce(order_payload->>'clientOrderId',order_payload->'submitted'->>'clientOrderId',order_payload->'_hunchSubmitted'->>'clientOrderId') = $2
            and ($6::uuid is null or order_row.id = $6)
            and order_row.venue_order_id not like 'history:%'
          limit 2`,
        [
          userId,
          clientOrderId,
          row.wallet_address,
          normalizeLimitlessRawTokenId(row.token_id),
          tokenId,
          row.order_id,
        ],
      );
      const order = rows.length === 1 ? rows[0] : undefined;
      const status = order?.status;
      if (
        status === "filled" &&
        (order?.verified_buy_state === "verified" ||
          (!row.requires_verified_fill &&
            row.state !== "revoked" &&
            order?.verified_buy_state !== "revoked" &&
            !order?.has_prior_proof))
      ) {
        executionStatus = "filled";
      }
      if (status === "failed") executionStatus = "failed";
      // The order journal stores a terminal FOK no-fill as expired.
      if (status === "expired" || status === "no_fill")
        executionStatus = "no_fill";
      if (
        executionStatus === "pending" &&
        row.state === "confirmed" &&
        ((rows.length === 0 && !row.order_id) ||
          (row.requires_verified_fill &&
            status === "filled" &&
            order?.verified_buy_state !== "revoked"))
      ) {
        const facts = verifiedBuyFactsSchema.safeParse(row.execution_facts);
        if (
          facts.success &&
          facts.data.instrument.venue === "limitless" &&
          /[1-9]/u.test(facts.data.grossShares) &&
          facts.data.owner.toLowerCase() === row.wallet_address.toLowerCase() &&
          facts.data.canonicalPurchaseKey === row.canonical_purchase_key &&
          canonicalJsonHash(facts.data.instrument) ===
            canonicalJsonHash(row.instrument)
        )
          executionStatus = "filled";
      }
      if (
        executionStatus === "pending" &&
        rows.length === 0 &&
        !row.order_id &&
        row.frozen_order_hash
      )
        executionStatus =
          (await readLimitlessFundedCopyTerminalStatus(db, {
            userId,
            clientOrderId,
            orderHash: row.frozen_order_hash,
          })) ?? "pending";
    }
    if (executionStatus === "pending" && row.state === "revoked")
      executionStatus = undefined;
    if (
      executionStatus === "pending" &&
      row.state === "pending" &&
      row.submission_started_at &&
      row.safe_full_fill &&
      !row.order_id &&
      !row.execution_id
    )
      executionStatus = "filled";
  } else if (
    row.state === "pending" &&
    row.legacy_limitless_fok &&
    row.submission_started_at &&
    row.frozen_order_hash &&
    !row.order_id &&
    !row.execution_id
  ) {
    const clientOrderId = row.provider_reference.match(
      /^limitless:clob:8453:(hunch-[a-f0-9]{32})$/u,
    )?.[1];
    const tokenId = row.token_id && normalizeLimitlessRawTokenId(row.token_id);
    const instrument = verifiedBuyFactsSchema.shape.instrument.safeParse(
      row.instrument,
    );
    if (
      clientOrderId &&
      tokenId &&
      instrument.success &&
      instrument.data.venue === "limitless" &&
      normalizeLimitlessRawTokenId(instrument.data.tokenId) === tokenId &&
      (await wasLimitlessLegacyFundedCopyProvenAbsent(db, {
        userId,
        clientOrderId,
        marketId: instrument.data.marketId,
        tokenId,
      }))
    ) {
      state = "failed";
      executionStatus = "failed";
    }
  }
  return {
    id: row.id,
    state,
    sourceRef,
    ...(executionStatus ? { executionStatus } : {}),
    purchaseRef: row.order_id
      ? { kind: "order", id: row.order_id }
      : row.execution_id
        ? { kind: "execution", id: row.execution_id }
        : null,
    createdAt: row.created_at.toISOString(),
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    updatedAt: row.updated_at.toISOString(),
  };
}

export function copyPayloadHash(prepared: PreparedTrade): string {
  const intent = prepared.intent;
  return canonicalJsonHash({
    sourceRef: intent.sourceRef,
    venue: intent.venue,
    action: intent.action,
    marketId: intent.target.marketId,
    tokenId: intent.target.tokenId,
    outcome: intent.outcome ?? intent.target.outcome,
    amount: intent.amount,
    orderType: intent.orderType ?? null,
    limitPrice: intent.limitPrice ?? null,
    walletAddress: intent.walletAddress,
    slippageBps: intent.slippageBps ?? null,
  });
}

export function requireSameInstrument(
  prepared: PreparedTrade,
  instrument: Instrument,
  config: CurrentInstrumentConfig = {},
): void {
  const intent = prepared.intent;
  if (
    intent.action !== "BUY" ||
    intent.venue !== instrument.venue ||
    intent.target.marketId !== instrument.marketId ||
    intent.target.tokenId !== instrument.tokenId ||
    (intent.outcome ?? intent.target.outcome) !== instrument.outcome
  )
    throw new SocialError("copy_instrument_mismatch", 409);
  if (instrument.venue === "polymarket") {
    const payload = isRecord(prepared.venuePayload)
      ? prepared.venuePayload
      : {};
    const context = parsePolymarketAssetContext(
      payload.assetContext ?? intent.target.assetContext,
    );
    if (
      !context ||
      `${context.chainId}:${context.positionContract.toLowerCase()}:${context.protocolVersion}` !==
        instrument.generation
    )
      throw new SocialError("copy_generation_mismatch", 409);
  } else if (instrument.venue === "limitless") {
    if (
      !config.limitlessPositionContract ||
      instrument.generation !==
        `8453:${config.limitlessPositionContract.toLowerCase()}:${instrument.tokenId}`
    )
      throw new SocialError("copy_generation_mismatch", 409);
  } else if (instrument.generation !== `solana:mainnet:${instrument.tokenId}`) {
    throw new SocialError("copy_generation_mismatch", 409);
  }
}

export async function resolveCopySource(
  db: Db,
  userId: string,
  sourceRef: SocialSourceRef,
) {
  const resolved = await resolveSocialPolicy(db);
  if (!resolved.policy.enabled || !resolved.policy.copyEnabled)
    throw new SocialError("copy_disabled", 409);
  const account = await db.query<{ allowed: boolean }>(
    `select is_active and social_suspended_at is null as allowed
    from users where id=$1`,
    [userId],
  );
  if (!account.rows[0]?.allowed)
    throw new SocialError("social_account_unavailable", 403);
  // The retained-authorization transaction holds this lock through its insert;
  // source hide/retraction cannot interleave between visibility and persistence.
  await db.query(
    `select id from ${sourceRef.kind === "thesis" ? "user_theses" : "ai_notes"} where id=$1 for share`,
    [sourceRef.id],
  );
  const source = await readVisibleSocialSource(db, userId, sourceRef);
  let instrument: Instrument;
  if (source.kind === "thesis") instrument = source.facts.instrument;
  else {
    const parsed = verifiedBuyFactsSchema.shape.instrument.safeParse(
      source.metrics.socialInstrumentV1,
    );
    if (
      !parsed.success ||
      parsed.data.marketId !== source.marketId ||
      parsed.data.outcome !== source.side
    )
      throw new SocialError("source_instrument_unavailable", 409);
    instrument = parsed.data;
  }

  const market = await db.query<{ expiration_time: Date | null }>(
    `select expiration_time from unified_markets where id=$1`,
    [instrument.marketId],
  );
  if (
    !market.rows[0] ||
    (market.rows[0].expiration_time?.toISOString() ?? null) !==
      instrument.expiry
  )
    throw new SocialError("copy_expiry_mismatch", 409);
  return { instrument, revision: resolved.revision };
}
export async function authorizeCopySource(
  db: Db,
  prepared: PreparedTrade,
  config: CurrentInstrumentConfig = {},
): Promise<{
  sourceRef: SocialSourceRef;
  instrument: Instrument;
  snapshot: unknown;
}> {
  const sourceRef = prepared.intent.sourceRef;
  if (!sourceRef) throw new SocialError("copy_source_required");
  const resolved = await resolveCopySource(
    db,
    prepared.intent.actor.userId,
    sourceRef,
  );
  const { instrument } = resolved;
  requireSameInstrument(prepared, instrument, config);
  const payload = isRecord(prepared.venuePayload) ? prepared.venuePayload : {};
  const limitlessClob =
    instrument.venue === "limitless" && payload.submissionContext !== undefined
      ? retainLimitlessCopySubmission({
          order: payload.orderPayload,
          context: payload.submissionContext,
          walletAddress: prepared.intent.walletAddress,
          tokenId: instrument.tokenId,
        })
      : null;
  if (
    instrument.venue === "limitless" &&
    payload.submissionContext !== undefined &&
    !limitlessClob
  )
    throw new SocialError("copy_submission_identity_unavailable", 409);
  return {
    sourceRef,
    instrument,
    snapshot: {
      sourceRef,
      instrument,
      policyRevision: resolved.revision,
      submission: {
        walletAddress: prepared.intent.walletAddress,
        positionOwner:
          typeof payload.positionWalletAddress === "string"
            ? payload.positionWalletAddress
            : prepared.intent.walletAddress,
        assetContext: payload.assetContext ?? null,
        marketAddress: payload.marketAddress ?? null,
        ...(limitlessClob
          ? {
              limitlessClob,
              orderType: prepared.intent.orderType,
              ...(typeof payload.marketSlug === "string"
                ? { limitlessProviderMarketSlug: payload.marketSlug }
                : {}),
              ...(typeof payload.ownerId === "number" &&
              Number.isSafeInteger(payload.ownerId) &&
              payload.ownerId > 0
                ? { limitlessProviderOwnerId: payload.ownerId }
                : {}),
            }
          : {}),
      },
    },
  };
}

/** Commit exact identity before submit. A retry is reconciliation, never a fresh buy. */
export async function retainCopyBeforeSubmission(
  pool: Pool,
  input: {
    prepared: PreparedTrade;
    providerReference: string;
    preparedFingerprint: string;
    limitlessPositionContract?: string;
  },
): Promise<RetainedCopyAttempt> {
  if (!input.prepared.intent.sourceRef)
    throw new SocialError("copy_source_required");
  const userId = input.prepared.intent.actor.userId;
  const key = input.prepared.intent.idempotencyKey;
  const payloadHash = copyPayloadHash(input.prepared);
  const payload = input.prepared.venuePayload;
  const targetTokenId = input.prepared.intent.target.tokenId;
  const clientOrderId = /^limitless:clob:8453:(.+)$/.exec(
    input.providerReference,
  )?.[1];
  const limitlessFokScope =
    clientOrderId &&
    targetTokenId &&
    input.prepared.intent.venue === "limitless" &&
    input.prepared.intent.orderType === "FOK" &&
    isRecord(payload) &&
    isRecord(payload.submissionContext) &&
    payload.submissionContext.collateralFeeModule
      ? {
          userId,
          walletAddress: input.prepared.intent.walletAddress,
          tokenId: targetTokenId,
          side: "BUY" as const,
          clientOrderId,
        }
      : undefined;
  return tx(pool, async (client) => {
    // Account deletion/merge acquires these same user rows. A new authorization
    // cannot pass an activity check before deletion and insert after its commit.
    const accounts = await client.query<{ id: string; is_active: boolean }>(
      `select id,is_active from users where id=$1 or id=(select author_id from user_theses where id=$2)
      order by id for update`,
      [
        userId,
        input.prepared.intent.sourceRef?.kind === "thesis"
          ? input.prepared.intent.sourceRef.id
          : null,
      ],
    );
    if (!accounts.rows.find((account) => account.id === userId)?.is_active)
      throw new SocialError("social_account_unavailable", 403);
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `social-copy:${userId}:${key}`,
    ]);
    const existing = await client.query<{
      id: string;
      payload_hash: string;
      provider_reference: string;
      prepared_fingerprint: string;
      state: string;
      submission_started_at: Date | null;
      collateral_fee: boolean | null;
    }>(
      `
      select id,payload_hash,provider_reference,prepared_fingerprint,state,submission_started_at,
        (${frozenLimitlessFokCopySql}) as collateral_fee from copy_attributions
      where copier_user_id=$1 and idempotency_key=$2 for update`,
      [userId, key],
    );
    if (existing.rows[0]) {
      const saved = existing.rows[0];
      if (
        saved.payload_hash !== payloadHash ||
        saved.provider_reference !== input.providerReference ||
        saved.prepared_fingerprint !== input.preparedFingerprint
      )
        throw new SocialError("copy_idempotency_conflict", 409);
      // The exact frozen Copy can only be observed after dispatch, even if a
      // repair marked it failed. A new review must use a new request identity.
      if (saved.collateral_fee && saved.submission_started_at)
        throw new LimitlessCopyAlreadySubmittedError(key);
      const retried = await client.query<{ submission_attempt_token: string }>(
        `update copy_attributions
        set submission_attempt_token=gen_random_uuid(),state=case when state='failed' then 'pending' else state end,
          submission_started_at=case when state='failed' then null else submission_started_at end,
          repair_due_at=now(),updated_at=now() where id=$1 returning submission_attempt_token`,
        [saved.id],
      );
      const attempt = retried.rows[0];
      if (!attempt)
        throw new Error("Copy retry did not return attempt identity");
      return {
        id: saved.id,
        created: false,
        attemptToken: attempt.submission_attempt_token,
        priorSubmissionUncertain:
          saved.state !== "failed" && saved.submission_started_at !== null,
        limitlessFokScope,
      };
    }
    // Only an already-retained attempt may recover a prior local submission.
    // New source attribution cannot be added to an existing economic identity,
    // even when chain timestamps put both events within the same second.
    const priorPurchase = await findCopyPurchase(client, {
      userId,
      providerReference: input.providerReference,
    });
    if (priorPurchase.orderId || priorPurchase.executionId)
      throw new SocialError("copy_purchase_already_submitted", 409);
    const source = await authorizeCopySource(client, input.prepared, input);
    const inserted = await client.query<{
      id: string;
      submission_attempt_token: string;
    }>(
      `insert into copy_attributions
      (copier_user_id,source_thesis_id,source_ai_note_id,source_snapshot,instrument,idempotency_key,payload_hash,prepared_fingerprint,provider_reference,created_at)
      values ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,clock_timestamp()) returning id,submission_attempt_token`,
      [
        userId,
        source.sourceRef.kind === "thesis" ? source.sourceRef.id : null,
        source.sourceRef.kind === "hunch" ? source.sourceRef.id : null,
        JSON.stringify(source.snapshot),
        JSON.stringify(source.instrument),
        key,
        payloadHash,
        input.preparedFingerprint,
        input.providerReference,
      ],
    );
    const saved = inserted.rows[0];
    if (!saved) throw new Error("Copy insert did not return identity");
    return {
      id: saved.id,
      created: true,
      attemptToken: saved.submission_attempt_token,
      priorSubmissionUncertain: false,
      limitlessFokScope,
    };
  });
}

/** No executor may cross its request boundary without retaining broadcast uncertainty. */
export async function markCopySubmissionStarted(
  pool: Pool,
  userId: string,
  attempt: RetainedCopyAttempt,
  copyExecutionResponseVersion?: 1,
): Promise<void> {
  const mark = async (db: Db) => {
    const result = await db.query(
      `update copy_attributions set submission_started_at=coalesce(submission_started_at,now()),updated_at=now(),
        source_snapshot=case when $4 then jsonb_set(source_snapshot,'{submission,copyExecutionResponseVersion}','1'::jsonb) else source_snapshot end
    where id=$1 and copier_user_id=$2 and submission_attempt_token=$3 returning id`,
      [
        attempt.id,
        userId,
        attempt.attemptToken,
        Boolean(
          attempt.limitlessFokScope && copyExecutionResponseVersion === 1,
        ),
      ],
    );
    if (!result.rows.length)
      throw new SocialError("copy_attempt_superseded", 409);
  };
  const scope = attempt.limitlessFokScope;
  if (!scope) return mark(pool);
  return tx(pool, async (db) => {
    await lockLimitlessFokScope(db, scope);
    if (await readOtherPendingLimitlessFok(db, scope))
      throw new LimitlessCopyBlockedBeforeSubmissionError();
    await mark(db);
  });
}

/** A failed preflight cannot erase a previous or concurrent request's uncertainty. */
export async function markCopyDefinitelyNotBroadcast(
  db: Db,
  userId: string,
  attempt: RetainedCopyAttempt,
): Promise<void> {
  await db.query(
    `update copy_attributions set state='failed',updated_at=now()
    where id=$1 and copier_user_id=$2 and submission_attempt_token=$3
      and submission_started_at is null and state='pending'`,
    [attempt.id, userId, attempt.attemptToken],
  );
}

/** Only an authoritative first-attempt rejection or local pre-dispatch failure is terminal. */
export async function markCopyDefinitiveProviderRejection(
  db: Db,
  userId: string,
  attempt: RetainedCopyAttempt,
  executionOutcome?: "no_fill" | "failed" | "not_submitted",
): Promise<void> {
  if (attempt.priorSubmissionUncertain) return;
  await db.query(
    `update copy_attributions set state='failed',updated_at=now(),
      repair_due_at=case when $4::text='not_submitted' then 'infinity' else repair_due_at end,
      repair_lease_token=case when $4::text='not_submitted' then null else repair_lease_token end,
      repair_lease_until=case when $4::text='not_submitted' then null else repair_lease_until end,
      source_snapshot=case when $4::text is null then source_snapshot
        else jsonb_set(source_snapshot,'{submission,limitlessExecutionOutcome}',to_jsonb($4::text)) end
    where id=$1 and copier_user_id=$2 and submission_attempt_token=$3 and state='pending'`,
    [attempt.id, userId, attempt.attemptToken, executionOutcome ?? null],
  );
}

export async function noteLimitlessCopyLocator(
  db: Db,
  userId: string,
  attempt: RetainedCopyAttempt,
  locator: { providerOrderId: string | null; txHash: string | null },
  acceptedDelayed = false,
): Promise<void> {
  await db.query(
    `update copy_attributions set repair_due_at=case when $5 and not ((source_snapshot->'submission') ? 'limitlessAcceptedAt')
      then least(repair_due_at,now()) else repair_due_at end,
    source_snapshot=jsonb_set(source_snapshot,'{submission}', (source_snapshot->'submission')
      || jsonb_build_object('limitlessLocator', ${appendLimitlessObservedLocatorSql("source_snapshot #> '{submission,limitlessLocator}'", "($4::jsonb->>'providerOrderId')", "($4::jsonb->>'txHash')")})
      || case when $5 then jsonb_build_object('limitlessAcceptedAt',coalesce(source_snapshot #> '{submission,limitlessAcceptedAt}',to_jsonb(now()))) else '{}'::jsonb end)
    where id=$1 and copier_user_id=$2 and submission_attempt_token=$3
      and state='pending' and ($4::jsonb->>'providerOrderId' is null or
        coalesce(source_snapshot #>> '{submission,limitlessLocator,providerOrderId}',$4::jsonb->>'providerOrderId')=$4::jsonb->>'providerOrderId')`,
    [
      attempt.id,
      userId,
      attempt.attemptToken,
      JSON.stringify(locator),
      acceptedDelayed,
    ],
  );
}

export async function linkPersistedCopy(
  db: Db,
  input: { userId: string; idempotencyKey: string; persisted: PersistedTrade },
): Promise<void> {
  await db.query(
    `update copy_attributions set order_id=coalesce(order_id,$3),execution_id=coalesce(execution_id,$4),updated_at=now()
    where copier_user_id=$1 and idempotency_key=$2 and (order_id is null or order_id=$3)
      and (execution_id is null or execution_id=$4)`,
    [
      input.userId,
      input.idempotencyKey,
      input.persisted.orderId,
      input.persisted.executionId,
    ],
  );
  if (input.persisted.orderId)
    await db.query(
      "update orders set verified_buy_due_at=now() where id=$1 and user_id=$2",
      [input.persisted.orderId, input.userId],
    );
  if (input.persisted.executionId)
    await db.query(
      "update executions set verified_buy_due_at=now() where id=$1 and user_id=$2",
      [input.persisted.executionId, input.userId],
    );
}

/** Called after observation, never inferred from execution.status. */
export async function reconcileCopyFacts(
  db: Db,
  input: {
    purchaseRef: { kind: "order" | "execution"; id: string };
    userId: string;
    state: "pending" | "verified" | "revoked";
    facts: VerifiedBuyFacts | null;
  },
): Promise<void> {
  const column =
    input.purchaseRef.kind === "order" ? "order_id" : "execution_id";
  const table = input.purchaseRef.kind === "order" ? "orders" : "executions";
  if (input.state === "pending") return;
  if (input.state === "revoked") {
    await db.query(
      `update copy_attributions set state='revoked',updated_at=now()
      where ${column}=$1 and copier_user_id=$2 and exists(select 1 from ${table} purchase_row
        where purchase_row.id=$1 and purchase_row.user_id=$2 and purchase_row.verified_buy_state='revoked')`,
      [input.purchaseRef.id, input.userId],
    );
    return;
  }
  if (!input.facts) return;
  const timelyPurchase = copyPurchaseIsTimelySql(
    "$6::timestamptz",
    "copy_row.created_at",
  );
  await db.query(
    `update copy_attributions copy_row
    set state=case when ${timelyPurchase} then 'confirmed' else 'revoked' end,
      canonical_purchase_key=$3,facts_revision=$4,
      confirmed_at=case when ${timelyPurchase} then coalesce(confirmed_at,now()) else confirmed_at end,updated_at=now()
    where ${column}=$1 and copier_user_id=$2 and instrument=$5::jsonb
      and exists(select 1 from ${table} purchase_row where purchase_row.id=$1 and purchase_row.user_id=$2
        and purchase_row.verified_buy_state='verified' and purchase_row.verified_buy_facts->>'evidenceRevision'=$4)`,
    [
      input.purchaseRef.id,
      input.userId,
      input.facts.canonicalPurchaseKey,
      input.facts.evidenceRevision,
      JSON.stringify(input.facts.instrument),
      input.facts.purchasedAt,
    ],
  );
}

async function findCopyPurchase(
  db: Db,
  input: { userId: string; providerReference: string },
): Promise<{ orderId: string | null; executionId: string | null }> {
  const poly = input.providerReference.match(
    /^polymarket:137:(0x[0-9a-f]{40}):(0x[0-9a-f]{64})$/i,
  );
  const dflow = input.providerReference.match(
    /^dflow:mainnet:([^:]+):([^:]+)$/,
  );
  const clob = input.providerReference.match(/^limitless:clob:8453:(.+)$/);
  const amm = input.providerReference.match(
    /^limitless:amm:8453:(0x[0-9a-f]{64}):(\d+)$/i,
  );
  let orderId: string | null = null;
  let executionId: string | null = null;
  if (poly?.[1] && poly[2]) {
    const found = await db.query<{ id: string }>(
      `select id from orders where user_id=$1 and venue='polymarket'
      and lower(order_hash)=$2 and lower(order_payload->'assetContext'->>'exchangeAddress')=$3 order by id limit 1`,
      [input.userId, poly[2].toLowerCase(), poly[1].toLowerCase()],
    );
    orderId = found.rows[0]?.id ?? null;
  } else if (dflow?.[1] && dflow[2]) {
    const found = await db.query<{ id: string }>(
      `select id from executions where user_id=$1 and venue='kalshi'
      and tx_signature=$2 and wallet_address=$3 order by created_at,id limit 1`,
      [input.userId, dflow[1], dflow[2]],
    );
    executionId = found.rows[0]?.id ?? null;
  } else if (clob?.[1]) {
    const found = await db.query<{ id: string }>(
      `select id from orders where user_id=$1 and venue='limitless'
      and coalesce(order_payload->>'clientOrderId',order_payload->'submitted'->>'clientOrderId',order_payload->'_hunchSubmitted'->>'clientOrderId')=$2
      order by id limit 1`,
      [input.userId, clob[1]],
    );
    orderId = found.rows[0]?.id ?? null;
  } else if (amm?.[1] && amm[2]) {
    // The retained provider key uses the raw token; the AMM order recorder
    // persists its scoped token spelling, regardless of the request's alias.
    const tokenId = normalizeLimitlessScopedTokenId(amm[2]);
    const found = await db.query<{ id: string }>(
      `select id from orders where user_id=$1 and venue='limitless'
      and venue_order_id=$2 order by id limit 1`,
      [input.userId, `amm:${amm[1].toLowerCase()}:${tokenId}`],
    );
    orderId = found.rows[0]?.id ?? null;
  }
  return { orderId, executionId };
}

/** Bounded identity-only recovery; never amount/time proximity or resubmission. */
export async function recoverCopyPurchaseLinks(
  db: Db,
  limit: number,
): Promise<number> {
  const pending = await db.query<{
    id: string;
    copier_user_id: string;
    provider_reference: string;
    instrument: Instrument;
  }>(
    `
    select id,copier_user_id,provider_reference,instrument from copy_attributions
    where copier_user_id is not null and state='pending' and order_id is null and execution_id is null
      and instrument->>'venue' is distinct from 'world'
      and not coalesce(source_snapshot #>> '{submission,orderType}'='FOK' and
        (source_snapshot #> '{submission,limitlessClob,context}') ? 'collateralFeeModule',false)
    order by updated_at,id limit $1`,
    [limit],
  );
  let linked = 0;
  for (const row of pending.rows) {
    const { orderId, executionId } = await findCopyPurchase(db, {
      userId: row.copier_user_id,
      providerReference: row.provider_reference,
    });
    await db.query(
      `update copy_attributions set order_id=$2,execution_id=$3,updated_at=now()
      where id=$1 and order_id is null and execution_id is null`,
      [row.id, orderId, executionId],
    );
    if (orderId) {
      linked++;
      await db.query(
        "update orders set verified_buy_due_at=now() where id=$1",
        [orderId],
      );
    }
    if (executionId) {
      linked++;
      await db.query(
        "update executions set verified_buy_due_at=now() where id=$1",
        [executionId],
      );
    }
  }
  return linked;
}
