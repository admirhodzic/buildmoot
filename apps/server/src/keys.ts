import https from "node:https";
import http from "node:http";
import { isOpenRouter, type ModelSettings } from "@buildmoot/shared";
import { guard, NotPublic, type Network } from "../../../sandbox/addresses.mjs";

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

/**
 * Asks an open-weight model for one word, which costs next to nothing, and says what is wrong in words
 * for people. Nothing of what the address answers is passed on, whoever it belongs to.
 */
export async function checkModel(
  { url, model, host }: ModelSettings,
  key: string,
  network?: Network,
): Promise<string | null> {
  const body = JSON.stringify({
    ...{ model, max_tokens: 16, stream: false },
    messages: [{ role: "user", content: "Say hi." }],
    ...(host &&
      isOpenRouter(url) && {
        provider: { only: [host], allow_fallbacks: false },
      }),
  });
  const headers = {
    ...{ authorization: `Bearer ${key}`, "content-type": "application/json" },
    "content-length": Buffer.byteLength(body),
  };
  let status: number;
  try {
    const options = {
      ...guard(url, network),
      ...{ method: "POST", headers, agent: false }, // a new connection, so that its address is checked
      signal: AbortSignal.timeout(30_000),
    };
    // Unlike fetch, this follows no redirect, and connects only where `guard` allows.
    const send = url.startsWith("https:") ? https.request : http.request;
    status = await new Promise((resolve, reject) => {
      send(`${url}/chat/completions`, options, (answer) => {
        resolve(answer.statusCode ?? 0);
        answer.destroy();
      })
        .on("error", reject)
        .end(body);
    });
  } catch (error) {
    if (error instanceof NotPublic)
      return "This address cannot be used. It has to begin with https and be one that everybody on the internet can reach.";
    return "Nothing answered at this address, so the model was not saved. Check the address and try again.";
  }
  if (status === 200) return null;
  if (status === 401 || status === 403)
    return "The address did not accept this key.";
  if (status === 402) return "The account of this key has no credit left.";
  if (status === 429)
    return "The address is too busy or limits this key at the moment. Please try again.";
  if (status === 400 || status === 404)
    return `The address answered, but it does not offer this model there (error ${status}). Check the address and the model’s name${isOpenRouter(url) ? ", and the company on OpenRouter" : ""}.`;
  return `The address answered with error ${status}, so the model was not saved.`;
}
