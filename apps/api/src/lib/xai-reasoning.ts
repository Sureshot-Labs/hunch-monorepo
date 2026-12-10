import { z } from "zod";

// Responses API vocabulary, not OpenRouter's expanded effort enum.
export const xaiReasoningEffortSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
]);
export type XaiReasoningEffort = z.infer<typeof xaiReasoningEffortSchema>;

export function xaiSearchModel(value?: string | null): string {
  const model = value?.trim();
  return !model ||
    model === "grok-4-1-fast-reasoning" ||
    model === "grok-4-fast-reasoning"
    ? "grok-4.3"
    : model;
}

export function searchEffort(
  model: string,
  effort?: XaiReasoningEffort | null,
) {
  return (
    effort ??
    (["grok-4.3", "grok-4.3-latest"].includes(xaiSearchModel(model))
      ? "low"
      : null)
  );
}

// X keyword/semantic search treats to_date as exclusive midnight UTC.
// Only widen the retrieval envelope; evidence still uses the exact timestamp.
export function xSearchDates(now: Date, hours: number) {
  return {
    from_date: new Date(now.getTime() - hours * 3_600_000)
      .toISOString()
      .slice(0, 10),
    to_date: new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10),
  };
}

export function buildXaiReasoningOptions(input: {
  effort?: XaiReasoningEffort | null;
  legacyEffort?: XaiReasoningEffort;
}) {
  const effort = input.effort ?? input.legacyEffort;
  return effort == null ? {} : { reasoning: { effort } };
}
