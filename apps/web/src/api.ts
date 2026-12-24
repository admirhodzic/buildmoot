/** The backend answers these with a reason that is written for people. */
const EXPLAINED = new Set([409, 422, 503]);

export class NotFound extends Error {}

/** Calls the backend. Throws a message that can be shown to the person. */
export async function api<T = void>(
  method: string,
  path: string,
  body?: object,
): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: body && { "content-type": "application/json" },
    body: body && JSON.stringify(body),
  }).catch(() => {
    throw new Error("Buildmoot is not responding. Please try again.");
  });
  if (r.status === 401) location.reload(); // signed out somewhere else
  if (r.status === 404)
    throw new NotFound("This is no longer there, or you may not change it.");
  if (
    r.headers.get("content-type")?.includes("json") &&
    !r.ok &&
    EXPLAINED.has(r.status)
  )
    throw new Error((await r.json()).error);
  if (!r.ok) throw new Error("Something went wrong. Please try again.");
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
