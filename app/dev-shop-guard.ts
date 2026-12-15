// Rejection-only checks: Shopify's SDK must still verify every token.
export const permitsDevShop = (shop: unknown, expected?: string) =>
  !expected || (typeof shop === "string" && shop === expected);
export function assertDevShop(shop: unknown, expected?: string) {
  if (!permitsDevShop(shop, expected)) throw new Response("Not found", {status:404});
}
function assertTokenDestination(token: string, expected: string) {
  try {
    if (token.length > 8192) throw new Error("invalid token");
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[1]) throw new Error("invalid token");
    const claims: unknown = JSON.parse(atob(parts[1].replace(/-/g,"+").replace(/_/g,"/")));
    if (!claims || typeof claims !== "object" || !("dest" in claims) || typeof claims.dest !== "string") throw new Error("invalid destination");
    const dest = new URL(claims.dest);
    if (dest.origin !== "https://" + expected || dest.username || dest.password || dest.search || dest.hash || !["","/","/admin","/admin/"].includes(dest.pathname)) throw new Error("wrong store");
  } catch { throw new Response("Not found", {status:404}); }
}
export function assertDevAdminRequest(request: Request, expected?: string) {
  if (!expected) return;
  const url = new URL(request.url);
  for (const shop of url.searchParams.getAll("shop")) assertDevShop(shop,expected);
  for (const token of url.searchParams.getAll("id_token")) assertTokenDestination(token,expected);
  const auth = request.headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!match) throw new Response("Not found",{status:404});
    assertTokenDestination(match[1],expected);
  }
}
