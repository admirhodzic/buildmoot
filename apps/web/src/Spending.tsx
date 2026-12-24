import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  dollars,
  MAX_RUN_LIMIT,
  MIN_RUN_LIMIT,
  type Spending,
  type Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";

/** The workspace's key for Claude, and what each run may cost. Only owners can change them. */
export function SpendingSettings({
  workspace,
  onChange,
}: {
  workspace: Workspace;
  onChange: () => void;
}) {
  const [spending, setSpending] = useState<Spending | null>(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState("");
  const [limit, setLimit] = useState<string | null>(null); // null until someone edits it
  const path = `/api/workspaces/${workspace.id}`;
  const isOwner = workspace.role === "owner";

  const load = useCallback(
    () =>
      api<Spending>("GET", `${path}/spending`).then(setSpending, (e) =>
        setProblem(messageOf(e)),
      ),
    [path],
  );
  useEffect(() => void load(), [load]);

  const act = async (method: string, url: string, body?: object) => {
    setBusy(true);
    setProblem("");
    try {
      await api(method, `${path}/${url}`, body);
      setKey("");
      setLimit(null);
    } catch (error) {
      setProblem(messageOf(error));
    }
    onChange();
    await load();
    setBusy(false);
  };
  if (!spending) return problem ? <p role="alert">{problem}</p> : null;

  const saved = (spending.runLimit / 1e6).toFixed(2);
  const saveKey = (e: FormEvent) => {
    e.preventDefault();
    if (!busy) void act("PUT", "key", { key: key.trim() });
  };
  const saveLimit = (e: FormEvent) => {
    e.preventDefault();
    const cents = Math.round(Number(limit) * 100);
    if (!busy) void act("PUT", "run-limit", { limit: cents * 10_000 });
  };
  return (
    <article>
      <h3>Claude</h3>
      <div className="row">
        <span>
          {spending.key
            ? `Anthropic key ending in ${spending.key.hint}, added by ${spending.key.addedBy}`
            : "No Anthropic key yet"}
        </span>
        {isOwner && spending.key && (
          <button
            disabled={busy}
            onClick={() => {
              if (
                confirm(
                  "Remove the key? Claude cannot start new runs without one. The key stays valid at Anthropic.",
                )
              )
                void act("DELETE", "key");
            }}
          >
            Remove
          </button>
        )}
      </div>
      {isOwner && !spending.canStoreKeys && (
        <p>
          This server cannot store keys yet. Whoever runs it needs to set{" "}
          <code>KEY_ENCRYPTION_KEY</code>.
        </p>
      )}
      {isOwner && spending.canStoreKeys && (
        <form onSubmit={saveKey}>
          <label>
            {spending.key ? "Replace the key" : "Anthropic API key"}
            <input
              type="password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="sk-ant-…"
              autoComplete="off"
              spellCheck={false}
              minLength={20}
              maxLength={300}
              required
            />
          </label>
          <button disabled={busy}>Save</button>
        </form>
      )}
      {isOwner ? (
        <form onSubmit={saveLimit}>
          <label>
            Limit for each run, in US dollars
            <input
              type="number"
              value={limit ?? saved}
              onChange={(e) => setLimit(e.target.value)}
              min={MIN_RUN_LIMIT / 1e6}
              max={MAX_RUN_LIMIT / 1e6}
              step="0.01"
              required
            />
          </label>
          {limit !== null && limit !== saved && (
            <button disabled={busy}>Save</button>
          )}
        </form>
      ) : (
        <p>Each run can cost up to {dollars(spending.runLimit)}.</p>
      )}
      {problem && <p role="alert">{problem}</p>}
    </article>
  );
}
