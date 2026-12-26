import { useCallback, useEffect, useState } from "react";
import {
  isOpenRouter,
  isTested,
  MAX_CONTEXT,
  MAX_PRICE,
  MIN_CONTEXT,
  openProvider,
  TESTED_MODELS,
  type ModelSettings,
  type OpenModel,
  type Spending,
  type Workspace,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { Action, confirmed, Pill } from "./ui.tsx";

const OTHER: ModelSettings = {
  ...{ name: "", url: "", model: "", host: null },
  ...{ prices: { input: 0, cached: 0, output: 0 }, context: 128_000 },
};
const perMillion = (micros: number) => {
  const amount = String(micros / 1e6);
  return `$${amount.length < 4 ? (micros / 1e6).toFixed(2) : amount}`;
};

/** Models that have an address of their own. Agents work with them through OpenCode. */
export function OpenModels({
  workspace,
  spending,
}: {
  workspace: Workspace;
  spending: Spending;
}) {
  const [models, setModels] = useState<OpenModel[] | null>(null);
  const [problem, setProblem] = useState("");
  /** The id of the model that is being changed, or "new". */
  const [open, setOpen] = useState("");
  const isOwner = workspace.role === "owner";
  const path = `/api/workspaces/${workspace.id}/models`;
  const load = useCallback(
    () =>
      api<OpenModel[]>("GET", path).then(setModels, (e) =>
        setProblem(messageOf(e)),
      ),
    [path],
  );
  useEffect(() => void load(), [load]);

  /** Resolves to why it did not work, or to nothing. */
  const act = async (method: string, url: string, body?: object) => {
    setProblem("");
    try {
      await api(method, url, body);
      setOpen("");
    } catch (error) {
      return messageOf(error);
    } finally {
      await load();
    }
  };
  if (!models) return problem ? <p role="alert">{problem}</p> : null;

  return (
    <div className="stack">
      {models.length === 0 && open !== "new" && (
        <p>No open-weight models have been added yet.</p>
      )}
      {models.map(({ id, ...settings }) => {
        const { name, url, model, prices } = settings;
        const key = spending.keys.find((k) => k.provider === openProvider(id));
        return (
          <article className="card" key={id}>
            {open === id ? (
              <>
                <h3>Change {name}</h3>
                <ModelForm
                  saved={settings}
                  onCancel={() => setOpen("")}
                  onSave={(news) => act("PUT", `/api/models/${id}`, news)}
                />
              </>
            ) : (
              <>
                <div className="row">
                  <h3>
                    {name}{" "}
                    {isTested(settings) ? (
                      <Pill tone="good">Tested</Pill>
                    ) : (
                      <Pill tone="ask">Not tested</Pill>
                    )}
                  </h3>
                  {isOwner && (
                    <div className="buttons">
                      <Action
                        look="ghost"
                        aria-label={`Edit ${name}`}
                        onClick={() => setOpen(id)}
                      >
                        Edit
                      </Action>
                      <Action
                        look="ghost"
                        aria-label={`Remove ${name}`}
                        onClick={async () => {
                          const question = {
                            title: `Remove ${name}?`,
                            text: "Its key is deleted here. It stays valid where you got it.",
                            action: "Remove",
                          };
                          if (await confirmed(question))
                            setProblem(
                              (await act("DELETE", `/api/models/${id}`)) ?? "",
                            );
                        }}
                      >
                        Remove
                      </Action>
                    </div>
                  )}
                </div>
                <p className="help break">
                  <code>{model}</code> at {url}
                  {settings.host && `, only from ${settings.host}`}
                </p>
                <p className="help">
                  {perMillion(prices.input)} read, {perMillion(prices.output)}{" "}
                  written for a million tokens
                  {key && ` · key ending in ${key.hint}`}
                  {key && `, added by ${key.addedBy}`}
                </p>
              </>
            )}
          </article>
        );
      })}
      {problem && <p role="alert">{problem}</p>}
      {isOwner &&
        spending.canStoreKeys &&
        (open === "new" ? (
          <article className="card">
            <h3>New model</h3>
            <ModelForm
              onCancel={() => setOpen("")}
              onSave={(news) => act("POST", path, news)}
            />
          </article>
        ) : (
          <div className="buttons">
            <Action icon="plus" onClick={() => setOpen("new")}>
              Add a model
            </Action>
          </div>
        ))}
    </div>
  );
}

interface ModelFormProps {
  /** Without it, this adds a new model. */
  saved?: ModelSettings;
  onCancel: () => void;
  /** Resolves to why it did not work, or to nothing. */
  onSave: (
    settings: ModelSettings & { key: string | null },
  ) => Promise<string | undefined>;
}

const textOf = ({ prices, context, host, ...rest }: ModelSettings) => ({
  ...{ ...rest, host: host ?? "", context: String(context) },
  input: String(prices.input / 1e6),
  cached: String(prices.cached / 1e6),
  output: String(prices.output / 1e6),
});

function ModelForm({ saved, onCancel, onSave }: ModelFormProps) {
  /** Which tested model this is, or "other". */
  const [preset, setPreset] = useState(saved ? "other" : "0");
  const [draft, setDraft] = useState(textOf(saved ?? TESTED_MODELS[0]!));
  const [key, setKey] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (news: Partial<typeof draft>) => setDraft({ ...draft, ...news });
  const isOther = preset === "other";
  const host = isOpenRouter(draft.url) ? draft.host.trim() || null : null;
  const isElsewhere =
    !saved ||
    saved.url !== draft.url.trim() ||
    saved.model !== draft.model ||
    saved.host !== host;
  const micros = (dollars: string) => Math.round(Number(dollars) * 1e6);
  const price = (name: "input" | "cached" | "output", label: string) => (
    <label>
      {label}
      <input
        type="number"
        value={draft[name]}
        onChange={(e) => set({ [name]: e.target.value })}
        min={0}
        max={MAX_PRICE / 1e6}
        step="any"
        required
      />
    </label>
  );
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        const prices = {
          input: micros(draft.input),
          cached: micros(draft.cached),
          output: micros(draft.output),
        };
        const { name, url, model, context } = draft;
        const wrong = await onSave({
          ...{ name, url: url.trim(), model, host, prices },
          ...{ context: Number(context), key: key.trim() || null },
        });
        setBusy(false);
        setProblem(wrong ?? "");
      }}
    >
      {!saved && (
        <label>
          Model
          <select
            value={preset}
            onChange={(e) => {
              setPreset(e.target.value);
              const its = TESTED_MODELS[Number(e.target.value)];
              // People have to enter the prices: with 0, the spending limit does nothing.
              const prices = { input: "", cached: "", output: "" };
              setDraft(its ? textOf(its) : { ...textOf(OTHER), ...prices });
            }}
          >
            {TESTED_MODELS.map((m, i) => (
              <option key={i} value={i}>
                {m.name} on OpenRouter (tested)
              </option>
            ))}
            <option value="other">Another model</option>
          </select>
          <span className="help">
            {isOther
              ? "Any model whose API works like OpenAI’s Chat Completions, and that can use tools. Buildmoot has not tested it, so watch its first tasks."
              : "It passed the same tests as Claude and Codex: doing a task, taking messages while it works, and keeping to its limit."}
          </span>
        </label>
      )}
      {isOther && (
        <>
          <label>
            Name
            <input
              value={draft.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder="Qwen on our own server"
              maxLength={60}
              autoComplete="off"
              required
            />
          </label>
          <label>
            Address of its API
            <input
              type="url"
              className="code"
              value={draft.url}
              onChange={(e) => set({ url: e.target.value })}
              placeholder="https://example.com/v1"
              maxLength={500}
              autoComplete="off"
              spellCheck={false}
              required
            />
            <span className="help">
              Without /chat/completions at the end. It has to be reachable from
              the internet.
            </span>
          </label>
          <label>
            What the API calls the model
            <input
              className="code"
              value={draft.model}
              onChange={(e) => set({ model: e.target.value.trim() })}
              placeholder="qwen/qwen3-coder"
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>
          {isOpenRouter(draft.url) && (
            <label>
              Company on OpenRouter
              <input
                className="code"
                value={draft.host}
                onChange={(e) => set({ host: e.target.value })}
                placeholder="parasail/fp8"
                maxLength={100}
                autoComplete="off"
                spellCheck={false}
              />
              <span className="help">
                OpenRouter sends requests to many companies with different
                prices. Name one to always use that.
              </span>
            </label>
          )}
          <fieldset className="prices">
            <legend>Prices for a million tokens, in US dollars</legend>
            {price("input", "Read")}
            {price("cached", "Read again")}
            {price("output", "Written")}
            <span className="help">
              Buildmoot counts each run’s cost with these. With 0, only the time
              limit of a run ends it.
            </span>
          </fieldset>
          <label>
            How many tokens it can read at once
            <input
              type="number"
              value={draft.context}
              onChange={(e) => set({ context: e.target.value })}
              min={MIN_CONTEXT}
              max={MAX_CONTEXT}
              step={1}
              required
            />
          </label>
        </>
      )}
      <label>
        {isOpenRouter(draft.url) ? "OpenRouter API key" : "API key"}
        <input
          type="password"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={isElsewhere ? "" : "Leave empty to keep the saved one"}
          autoComplete="off"
          spellCheck={false}
          maxLength={300}
          required={isElsewhere}
        />
        <span className="help">
          Buildmoot asks the model for one word to see whether everything works.
        </span>
      </label>
      {problem && <p role="alert">{problem}</p>}
      <div className="buttons">
        <button className="button primary" disabled={busy}>
          {busy ? "Trying the model…" : saved ? "Save" : "Add"}
        </button>
        <Action look="ghost" onClick={onCancel}>
          Cancel
        </Action>
      </div>
    </form>
  );
}
