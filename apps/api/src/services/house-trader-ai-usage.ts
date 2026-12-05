import type { DbQuery } from "../db.js";

type Usage = {
  cost?: number;
  prompt_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};
const count = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export async function recordHouseModelUsage(
  db: DbQuery,
  id: string,
  usage: Usage | undefined,
  choice: { action: string; reason: string } | null,
) {
  const cost = usage?.cost;
  const charged =
    typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
  const patch = {
    ...(charged ? { aiChargedRaw: Math.ceil(cost * 1e6).toString() } : {}),
    ...(choice
      ? { aiChoice: choice.action, aiChoiceReason: choice.reason }
      : {}),
    ...(count(usage?.prompt_tokens)
      ? { aiInputTokens: usage.prompt_tokens }
      : {}),
    ...(count(usage?.prompt_tokens_details?.cached_tokens)
      ? { aiCachedTokens: usage.prompt_tokens_details.cached_tokens }
      : {}),
  };
  if (!Object.keys(patch).length) return;
  try {
    await db.query(
      "update house_trader_actions set result=result || $2::jsonb where id=$1",
      [id, patch],
    );
  } catch (error) {
    if (charged) throw error;
    console.warn("house_ai_optional_telemetry_unavailable");
  }
}
