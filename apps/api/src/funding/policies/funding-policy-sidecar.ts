import type { Pool } from "@hunch/infra";

import { fetchActiveRuntimePolicy } from "../../repos/runtime-policies.js";
import {
  FUNDING_POLICY_KEY,
  fundingPolicyRevision,
  type FundingPolicyValidationIssue,
  type FundingRuntimePolicy,
} from "./funding-policy.js";
import {
  DEFAULT_FUNDING_INTENT_POLICY,
  compileFundingIntentPolicy,
  validateFundingIntentPolicy,
  type FundingIntentPolicy,
} from "./funding-policy-v2.js";

type Queryable = Pick<Pool, "query">;

export type ResolvedFundingPolicy = Readonly<{
  source: "default" | "db";
  policy: FundingIntentPolicy;
  runtime: FundingRuntimePolicy;
  revision: string;
  effectiveAt: Date | null;
  createdAt: Date | null;
  createdBy: string | null;
  invalidStoredPolicy: boolean;
  validationIssues: readonly FundingPolicyValidationIssue[];
}>;

function defaultResolvedPolicy(
  input: Readonly<{
    effectiveAt: Date | null;
    createdAt: Date | null;
    createdBy: string | null;
    invalidStoredPolicy: boolean;
    validationIssues: readonly FundingPolicyValidationIssue[];
  }>,
): ResolvedFundingPolicy {
  return {
    source: "default",
    policy: DEFAULT_FUNDING_INTENT_POLICY,
    runtime: compileFundingIntentPolicy(DEFAULT_FUNDING_INTENT_POLICY),
    revision: fundingPolicyRevision(DEFAULT_FUNDING_INTENT_POLICY),
    effectiveAt: input.effectiveAt,
    createdAt: input.createdAt,
    createdBy: input.createdBy,
    invalidStoredPolicy: input.invalidStoredPolicy,
    validationIssues: input.validationIssues,
  };
}

// Workers read the stored revision, without API-only account access checks.
export async function resolveStoredFundingPolicy(
  db: Queryable,
): Promise<ResolvedFundingPolicy> {
  const row = await fetchActiveRuntimePolicy(db, FUNDING_POLICY_KEY);
  if (!row) {
    return defaultResolvedPolicy({
      effectiveAt: null,
      createdAt: null,
      createdBy: null,
      invalidStoredPolicy: false,
      validationIssues: [],
    });
  }

  const metadata = {
    effectiveAt:
      row.effective_at instanceof Date ? row.effective_at : new Date(0),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(0),
    createdBy: row.created_by ?? row.created_by_admin_id,
  };
  const validated = validateFundingIntentPolicy(row.payload);
  if (!validated.ok) {
    return defaultResolvedPolicy({
      ...metadata,
      invalidStoredPolicy: true,
      validationIssues: validated.issues,
    });
  }
  return {
    source: "db",
    policy: validated.policy,
    runtime: validated.runtimePolicy,
    revision: fundingPolicyRevision(validated.policy),
    ...metadata,
    invalidStoredPolicy: false,
    validationIssues: [],
  };
}

export type FundingControlPlaneSnapshot = Readonly<{
  policy: FundingIntentPolicy;
  runtime: FundingRuntimePolicy;
  revision: string;
  invalidStoredPolicy: boolean;
}>;

export async function lockFundingPolicyForTransaction(
  db: Queryable,
): Promise<void> {
  await db.query<{ locked: unknown }>(
    "select pg_advisory_xact_lock(hashtext($1)) as locked",
    [FUNDING_POLICY_KEY],
  );
}

function snapshot(
  policy: FundingIntentPolicy,
  invalidStoredPolicy: boolean,
): FundingControlPlaneSnapshot {
  return {
    policy,
    runtime: compileFundingIntentPolicy(policy),
    revision: fundingPolicyRevision(policy),
    invalidStoredPolicy,
  };
}

export async function resolveFundingControlPlaneSnapshot(
  db: Queryable,
): Promise<FundingControlPlaneSnapshot> {
  const { rows } = await db.query<{ payload: unknown }>(
    `
      select payload
      from runtime_policies
      where policy_key = $1
        and effective_at <= now()
      order by effective_at desc, created_at desc
      limit 1
    `,
    [FUNDING_POLICY_KEY],
  );
  const row = rows[0];
  if (!row) return snapshot(DEFAULT_FUNDING_INTENT_POLICY, false);
  const validated = validateFundingIntentPolicy(row.payload);
  return validated.ok
    ? snapshot(validated.policy, false)
    : snapshot(DEFAULT_FUNDING_INTENT_POLICY, true);
}
