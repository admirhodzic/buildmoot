import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  dollars,
  MAX_RUN_LIMIT,
  MIN_RUN_LIMIT,
  PROVIDERS,
  type Provider,
  type Spending,
  type Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { Action, confirmed, Pill } from "./ui.tsx";

/** The workspace's keys for its agents' models, and what each run may cost. Only owners can change them. */
export function SpendingSettings({ workspace }: { workspace: Workspace }) {
  const [spending, setSpending] = useState<Spending | null>(null);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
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
    let worked = true;
    setBusy(true);
    setProblem("");
    try {
      await api(method, `${path}/${url}`, body);
      if (url === "run-limit") setLimit(null);
    } catch (error) {
      setProblem(messageOf(error));
      worked = false;
    }
    await load();
    setBusy(false);
    return worked;
  };
  if (!spending) return problem ? <p role="alert">{problem}</p> : null;

  const saved = (spending.runLimit / 1e6).toFixed(2);
  const saveLimit = (e: FormEvent) => {
    e.preventDefault();
    const cents = Math.round(Number(limit) * 100);
    if (!busy) void act("PUT", "run-limit", { limit: cents * 10_000 });
  };
  return (
    <article className="card">
      {Object.entries(PROVIDERS).map(([id, provider]) => (
        <ProviderKey
          key={id}
          provider={provider}
          saved={spending.keys.find((k) => k.provider === id)}
          isOwner={isOwner}
          canSave={isOwner && spending.canStoreKeys}
          busy={busy}
          onSave={(key) => act("PUT", `keys/${id}`, { key })}
          onRemove={() => void act("DELETE", `keys/${id}`)}
        />
      ))}
      {isOwner && !spending.canStoreKeys && (
        <p>
          This server cannot store keys yet. Whoever runs it needs to set{" "}
          <code>KEY_ENCRYPTION_KEY</code>.
        </p>
      )}
      {isOwner ? (
        <form className="inline" onSubmit={saveLimit}>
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
            <button className="button primary" disabled={busy}>
              Save
            </button>
          )}
        </form>
      ) : (
        <p>Each run can cost up to {dollars(spending.runLimit)}.</p>
      )}
      {problem && <p role="alert">{problem}</p>}
    </article>
  );
}

interface ProviderKeyProps {
  provider: Provider;
  saved: Spending["keys"][number] | undefined;
  isOwner: boolean;
  canSave: boolean;
  busy: boolean;
  /** Resolves to whether it worked. */
  onSave: (key: string) => Promise<boolean>;
  onRemove: () => void;
}

function ProviderKey(props: ProviderKeyProps) {
  const { provider, saved, isOwner, canSave, busy, onSave, onRemove } = props;
  const { name, keyStart } = provider;
  const [key, setKey] = useState("");
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!busy && (await onSave(key.trim()))) setKey("");
  };
  return (
    <div className="stack provider">
      <div className="row">
        <span>
          <strong>{name}</strong>{" "}
          {saved ? (
            <span className="help">
              Key ending in {saved.hint}, added by {saved.addedBy}
            </span>
          ) : (
            <Pill>No key yet</Pill>
          )}
        </span>
        {isOwner && saved && (
          <Action
            look="ghost"
            disabled={busy}
            onClick={async () => {
              const question = {
                title: `Remove the ${name} key?`,
                text: `Agents that use ${name} cannot start new runs without one. The key stays valid at ${name}.`,
                action: "Remove",
              };
              if (await confirmed(question)) onRemove();
            }}
          >
            Remove
          </Action>
        )}
      </div>
      {canSave && (
        <form className="inline" onSubmit={(e) => void save(e)}>
          <label>
            {saved ? `Replace the ${name} key` : `${name} API key`}
            <input
              type="password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder={`${keyStart}…`}
              autoComplete="off"
              spellCheck={false}
              minLength={20}
              maxLength={300}
              required
            />
          </label>
          <button className="button plain" disabled={busy || !key.trim()}>
            Save
          </button>
        </form>
      )}
    </div>
  );
}
