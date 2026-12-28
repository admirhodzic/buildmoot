/** The backend answers these with a reason that is written for people. */
const EXPLAINED = new Set([403, 409, 422, 503]);

/** The page offered something that the person may not do, so their role is probably another one now. */
export const ROLE_CHANGED = "buildmoot-role-changed";

export class NotFound extends Error {}
/** The backend gave a reason, and would give it again. */
export class Explained extends Error {}

/** Calls the backend. A file goes as it is. Throws a message that can be shown to the person. */
export async function api<T = void>(
  method: string,
  path: string,
  body?: object,
): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: body && {
      "content-type":
        body instanceof Blob ? "application/octet-stream" : "application/json",
    },
    body: body && (body instanceof Blob ? body : JSON.stringify(body)),
  }).catch(() => {
    throw new Error("Buildmoot is not responding. Please try again.");
  });
  if (r.status === 401) location.reload(); // signed out somewhere else
  if (r.status === 403) dispatchEvent(new Event(ROLE_CHANGED));
  if (r.status === 404)
    throw new NotFound("This is no longer there, or you may not change it.");
  if (
    r.headers.get("content-type")?.includes("json") &&
    !r.ok &&
    EXPLAINED.has(r.status)
  )
    throw new Explained((await r.json()).error);
  if (!r.ok) throw new Error("Something went wrong. Please try again.");
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Sends changes to a session. A key is kept until its request works, so that sending the same thing
 * again after a lost answer has no second effect.
 */
export function createSender() {
  const keys = new Map<string, string>();
  return async (method: string, path: string, body: object): Promise<void> => {
    const request = JSON.stringify([method, path, body]);
    const key = keys.get(request) ?? crypto.randomUUID();
    keys.set(request, key);
    await api(method, path, { key, ...body });
    keys.delete(request);
  };
}
