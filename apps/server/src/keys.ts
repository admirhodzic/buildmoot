type Answer = "ok" | "refused" | "unreachable";

interface Check {
  path: string;
  headers: Record<string, string>;
  /** Makes it a POST request. */
  body?: object;
}

/** How to ask each provider about a key without paying for it. */
const REQUESTS: Record<string, (key: string) => Check> = {
  anthropic: (key) => ({
    path: "/v1/models?limit=1",
    headers: { "x-api-key": key, "anthropic-version": "2026-10-21" },
  }),
  // Counts tokens. Unlike listing models, that is part of what Codex needs, and a key can be limited to it.
  openai: (key) => ({
    path: "/v1/responses/input_tokens",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: { model: "gpt-6.2-sol", input: "Hello" },
  }),
};

/** Asks a provider whether a key works. */
export async function checkKey(
  provider: string,
  url: string,
  key: string,
): Promise<Answer> {
  const { path, headers, body } = REQUESTS[provider]!(key);
  try {
    const r = await fetch(new URL(path, url), {
      headers,
      ...(body && { method: "POST", body: JSON.stringify(body) }),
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
