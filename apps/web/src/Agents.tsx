import { useCallback, useEffect, useState } from "react";
import {
  AGENT_NAME,
  aKeyOf,
  dollars,
  isOpen,
  isTested,
  LIMIT_STEP,
  MAX_INSTRUCTIONS,
  MAX_RUN_LIMIT,
  MIN_RUN_LIMIT,
  openModelId,
  openProvider,
  PROVIDERS,
  type AgentSettings,
  type OpenModel,
  type Spending,
  type Workspace,
  type WorkspaceAgent,
} from "@buildmoot/shared";
import { api, messageOf } from "./api.ts";
import { follow, settingsPath } from "./navigation.ts";
import { Action, Avatar, confirmed, LongText, Pill } from "./ui.tsx";

const NEW: AgentSettings = {
  ...{ name: "", provider: "anthropic", model: null, instructions: "" },
  ...{ limit: null, isReadOnly: false, isPaused: false },
};

/** What the page needs to know about the workspace's models. */
interface Known {
  models: OpenModel[];
  spending: Spending;
}

/** The workspace's agents. Only admins can change them, and everyone can see what they are told. */
export function Agents({ workspace }: { workspace: Workspace }) {
  const [agents, setAgents] = useState<WorkspaceAgent[] | null>(null);
  const [known, setKnown] = useState<Known | null>(null);
  const [problem, setProblem] = useState("");
  /** The id of the agent that is being changed, or "new". */
  const [open, setOpen] = useState("");
  const isAdmin = workspace.role === "admin";
  const path = `/api/workspaces/${workspace.id}`;

  const load = useCallback(async () => {
    try {
      const [agents, models, spending] = await Promise.all([
        api<WorkspaceAgent[]>("GET", `${path}/agents`),
        api<OpenModel[]>("GET", `${path}/models`),
        api<Spending>("GET", `${path}/spending`),
      ]);
      setAgents(agents);
      setKnown({ models, spending });
    } catch (error) {
      setProblem(messageOf(error));
    }
  }, [path]);
  useEffect(() => void load(), [load]);

  /** Resolves to why it did not work, or to nothing. */
  const act = async (method: string, url: string, body?: object) => {
    setProblem("");
    try {
      await api(method, url, body);
    } catch (error) {
      return messageOf(error);
    } finally {
      await load();
    }
  };
  if (!agents || !known) return problem ? <p role="alert">{problem}</p> : null;

  return (
    <div className="stack">
      {problem && <p role="alert">{problem}</p>}
      {agents.length === 0 && (
        <p>There are no agents, so nobody can be given work.</p>
      )}
      {agents.map(({ id, ...settings }) =>
        open === id ? (
          <article className="card" key={id}>
            <h3>Change {settings.name}</h3>
            <AgentForm
              saved={settings}
              known={known}
              action="Save"
              onCancel={() => setOpen("")}
              onSave={async (news) => {
                const problem = await act("PUT", `/api/agents/${id}`, news);
                if (!problem) setOpen("");
                return problem;
              }}
            />
          </article>
        ) : (
          <AgentCard
            key={id}
            settings={settings}
            known={known}
            isAdmin={isAdmin}
            onEdit={() => setOpen(id)}
            onPause={async (isPaused) => {
              const news = { ...settings, isPaused };
              setProblem((await act("PUT", `/api/agents/${id}`, news)) ?? "");
            }}
            onRemove={async () =>
              setProblem((await act("DELETE", `/api/agents/${id}`)) ?? "")
            }
          />
        ),
      )}
      {isAdmin &&
        (open === "new" ? (
          <article className="card">
            <h3>New agent</h3>
            <AgentForm
              saved={NEW}
              known={known}
              action="Add"
              onCancel={() => setOpen("")}
              onSave={async (news) => {
                const problem = await act("POST", `${path}/agents`, news);
                if (!problem) setOpen("");
                return problem;
              }}
            />
          </article>
        ) : (
          <div className="buttons">
            <Action icon="plus" onClick={() => setOpen("new")}>
              Add an agent
            </Action>
          </div>
        ))}
    </div>
  );
}

const price = (dollars: number) => `$${dollars.toFixed(2)}`;

/** Such as "Claude Code with Claude Opus 5.6". */
function describe({ provider, model }: AgentSettings, models: OpenModel[]) {
  if (isOpen(provider)) {
    const its = models.find((m) => m.id === openModelId(provider));
    return `OpenCode with ${its?.name ?? "a model that was removed"}`;
  }
  const { program, models: known } = PROVIDERS[provider] ?? {};
  const name = known?.find((m) => m.id === model)?.name ?? model;
  return `${program ?? provider} with ${name ?? "the standard model"}`;
}

interface AgentCardProps {
  settings: AgentSettings;
  known: Known;
  isAdmin: boolean;
  onEdit: () => void;
  onPause: (isPaused: boolean) => Promise<void>;
  onRemove: () => Promise<void>;
}

function AgentCard(props: AgentCardProps) {
  const { settings, known, isAdmin, onEdit, onPause, onRemove } = props;
  const { name, provider, instructions, limit, isPaused } = settings;
  const { models, spending } = known;
  const hasKey = spending.keys.some((k) => k.provider === provider);
  const its = models.find((m) => m.id === openModelId(provider));
  return (
    <article className="card agent-card">
      <div className="row">
        <div className="who">
          <Avatar name={name} isAgent />
          <div>
            <h3>
              {name} {isPaused && <Pill>Paused</Pill>}{" "}
              {settings.isReadOnly && <Pill>Only reads</Pill>}{" "}
              {!hasKey && <Pill tone="ask">No key yet</Pill>}{" "}
              {its && !isTested(its) && <Pill tone="ask">Untested model</Pill>}
            </h3>
            <p className="help">
              {describe(settings, models)} · up to{" "}
              {dollars(limit ?? spending.runLimit)} a run
            </p>
          </div>
        </div>
        {isAdmin && (
          <div className="buttons">
            <Action look="ghost" onClick={onEdit} aria-label={`Edit ${name}`}>
              Edit
            </Action>
            <Action
              look="ghost"
              onClick={() => onPause(!isPaused)}
              aria-label={`${isPaused ? "Resume" : "Pause"} ${name}`}
            >
              {isPaused ? "Resume" : "Pause"}
            </Action>
            <Action
              look="ghost"
              aria-label={`Remove ${name}`}
              onClick={async () => {
                const question = {
                  title: `Remove ${name}?`,
                  text: "Its work and its messages stay. Tasks that it should have done need another agent.",
                  action: "Remove",
                };
                if (await confirmed(question)) await onRemove();
              }}
            >
              Remove
            </Action>
          </div>
        )}
      </div>
      {instructions && <LongText text={instructions} />}
      {!hasKey && isAdmin && (
        <p className="help">
          {name} can start once you{" "}
          <a {...follow(settingsPath("models"))}>add {aKeyOf(provider)}</a>.
        </p>
      )}
    </article>
  );
}

interface AgentFormProps {
  saved: AgentSettings;
  known: Known;
  action: string;
  onCancel: () => void;
  /** Resolves to why it did not work, or to nothing. */
  onSave: (settings: AgentSettings) => Promise<string | undefined>;
}

function AgentForm({ saved, known, action, onCancel, onSave }: AgentFormProps) {
  const [draft, setDraft] = useState(saved);
  const [limit, setLimit] = useState(
    saved.limit === null ? "" : String(saved.limit / 1e6),
  );
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (news: Partial<AgentSettings>) => setDraft({ ...draft, ...news });
  const { models, spending } = known;
  const provider = PROVIDERS[draft.provider];
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        const micros = Math.round(Number(limit) * 1000) * LIMIT_STEP;
        const news = { ...draft, limit: limit === "" ? null : micros };
        const wrong = await onSave(news);
        setBusy(false);
        setProblem(wrong ?? "");
      }}
    >
      <label>
        Name
        <input
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          pattern={AGENT_NAME}
          title="One word that begins with a letter, with up to 30 letters, digits, - and _"
          placeholder="Reviewer"
          autoComplete="off"
          autoFocus
          required
        />
        <span className="help">
          One word. People write @{draft.name || "Reviewer"} to give it work.
        </span>
      </label>
      <label>
        Works with
        <select
          value={draft.provider}
          onChange={(e) => set({ provider: e.target.value, model: null })}
        >
          {Object.entries(PROVIDERS).map(([id, { name, program }]) => (
            <option key={id} value={id}>
              {program} ({name})
            </option>
          ))}
          {models.map((m) => (
            <option key={m.id} value={openProvider(m.id)}>
              OpenCode ({m.name}
              {!isTested(m) && ", not tested"})
            </option>
          ))}
        </select>
        <span className="help">
          Add open-weight models under{" "}
          <a {...follow(settingsPath("models"))}>Models and spending</a>.
        </span>
      </label>
      {provider && (
        <label>
          Model
          <select
            value={draft.model ?? ""}
            onChange={(e) => set({ model: e.target.value || null })}
          >
            <option value="">Standard model of this server</option>
            {provider.models.map(({ id, name, price: [read, written] }) => (
              <option key={id} value={id}>
                {name} ({price(read)} read, {price(written)} written)
              </option>
            ))}
          </select>
          <span className="help">
            Prices are for a million tokens, which is roughly 700,000 words.
          </span>
        </label>
      )}
      <label>
        Instructions
        <textarea
          value={draft.instructions}
          onChange={(e) => set({ instructions: e.target.value })}
          rows={5}
          maxLength={MAX_INSTRUCTIONS}
          placeholder="Write a test before each change. Keep changes small."
        />
        <span className="help">
          What this agent always keeps in mind. Everyone in the workspace can
          read it. Instructions for all agents belong to the{" "}
          <a {...follow(settingsPath("repositories"))}>repository</a>.
        </span>
      </label>
      <label>
        Limit for each run, in US dollars
        <input
          type="number"
          value={limit}
          onChange={(e) => setLimit(e.target.value)}
          min={MIN_RUN_LIMIT / 1e6}
          max={MAX_RUN_LIMIT / 1e6}
          step={LIMIT_STEP / 1e6}
          placeholder={(spending.runLimit / 1e6).toFixed(2)}
        />
        <span className="help">
          Leave it empty for the workspace’s limit, which is{" "}
          {dollars(spending.runLimit)}.
        </span>
      </label>
      <label className="choice">
        <input
          type="checkbox"
          className="switch"
          checked={draft.isReadOnly}
          onChange={(e) => set({ isReadOnly: e.target.checked })}
        />
        <span>
          Only reads
          <span className="help">
            It answers questions, plans and reviews. Nothing that it changes is
            saved, and it is the first choice for reviews.
          </span>
        </span>
      </label>
      {problem && <p role="alert">{problem}</p>}
      <div className="buttons">
        <button className="button primary" disabled={busy}>
          {action}
        </button>
        <Action look="ghost" onClick={onCancel}>
          Cancel
        </Action>
      </div>
      <p className="help">
        Changes count for work that people ask for from then on.
      </p>
    </form>
  );
}
