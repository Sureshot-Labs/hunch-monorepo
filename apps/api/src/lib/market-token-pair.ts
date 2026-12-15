type TokenPairSource = {
  venue: string | null;
  token_yes: unknown;
  token_no: unknown;
  clob_token_ids: unknown;
  pm_clob_token_ids?: unknown;
};

// Both detail and by-token must resolve the exact same pair. Only Polymarket
// requires CLOB array ordering. Other venues already carry canonical side IDs.
export function marketTokenPair(row: TokenPairSource) {
  const token = (id: unknown) => (id == null || id === "" ? null : String(id));
  if (row.venue !== "polymarket")
    return { yes: token(row.token_yes), no: token(row.token_no) };
  try {
    const ids: unknown = JSON.parse(
      String(row.clob_token_ids ?? row.pm_clob_token_ids),
    );
    if (Array.isArray(ids)) return { yes: token(ids[0]), no: token(ids[1]) };
  } catch {
    /* Missing or malformed CLOB bindings aren't substitutable. */
  }
  return { yes: null, no: null };
}
