import { ASTRA_63 } from "../lib/openrouter-reasoning.js";
import { z } from "zod";

// Operator limits; $0 disables only new inference. Paid work already in flight is not revoked.
export const moonshotsPolicySchema = z
  .object({
    model: z.enum(["openai/gpt-6.2-sol", "openai/gpt-6.1-sol", ASTRA_63]),
    dayBudgetUsd: z.number().min(0).max(100).multipleOf(0.01),
    maxCallsPerPass: z.number().int().min(1).max(8),
  })
  .strict();
export type MoonshotsPolicy = z.infer<typeof moonshotsPolicySchema>;
export const DEFAULT_MOONSHOTS_POLICY: MoonshotsPolicy = {
  model: "openai/gpt-6.2-sol",
  dayBudgetUsd: 1,
  maxCallsPerPass: 3,
};
// Worst-case charge at the request's input/output and routing price ceilings, not a configurable fee.
export const RESERVE_MICROS = 40_000;
// 12k input bytes + framing at up to $10/M (cache writes), 800 output at $40/M.
export function editorialReserve(model: MoonshotsPolicy["model"]) {
  return model === ASTRA_63 ? 4 * RESERVE_MICROS : RESERVE_MICROS;
}
export function moonBudget(policy: MoonshotsPolicy) {
  const micros = Math.round(policy.dayBudgetUsd * 100) * 10_000;
  return { micros, maxReservations: Math.floor(micros / RESERVE_MICROS) };
}
