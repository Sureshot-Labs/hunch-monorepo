// Catalog identity is distinct from execution permission and price routing.
// In particular, two Solana venues can use a mint with the same spelling.
export function catalogTokenVenue(tokenId: string) {
  if (tokenId.startsWith("world:")) return "world";
  if (tokenId.startsWith("kalshi:") || tokenId.startsWith("sol:"))
    return "kalshi";
  if (tokenId.startsWith("limitless:")) return "limitless";
  if (/^\d+$/.test(tokenId)) return "polymarket";
  return null;
}
