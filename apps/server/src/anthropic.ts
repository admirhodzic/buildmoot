/** Asks Anthropic whether a key works. Listing models is free. */
export async function checkKey(
  url: string,
  key: string,
): Promise<"ok" | "refused" | "unreachable"> {
  try {
    const r = await fetch(new URL("/v1/models?limit=1", url), {
      headers: { "x-api-key": key, "anthropic-version": "2026-10-21" },
      redirect: "error", // the key must not go anywhere else
      signal: AbortSignal.timeout(10_000),
    });
    await r.body?.cancel();
    if (r.ok) return "ok";
    return r.status === 401 || r.status === 403 ? "refused" : "unreachable";
  } catch {
    return "unreachable";
  }
}
