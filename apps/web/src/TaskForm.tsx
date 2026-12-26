import { useEffect, useRef, useState } from "react";
import { explainCircle, findCircle } from "@buildmoot/shared";
import { useSession } from "./context.ts";
import {
  catchUp,
  edit,
  settle,
  toFields,
  type Draft,
  type Editing,
  type Field,
  type Task,
} from "./tasks.ts";

export const LABELS: Record<Field, string> = {
  title: "Title",
  description: "Description",
  checks: "Done when",
  files: "Files it is expected to touch",
  responsible: "Responsible",
  agentId: "Agent",
  waitsFor: "Waits for",
};
const allOf = new Intl.ListFormat("en");

interface TaskEditorProps {
  /** Undefined for a new task, and for one that someone removed while it was open. */
  task?: Task;
  onClose: () => void;
}

/** Where a person writes a task or changes one. What others save meanwhile comes in at once. */
export function TaskEditor({ task, onClose }: TaskEditorProps) {
  const { me, list, send } = useSession();
  const [editing, setEditing] = useState<Editing>(() => {
    if (task) return edit(task);
    const draft: Draft = {
      ...{ title: "", description: "", checks: "", files: "" },
      ...{ responsible: me.id, agentId: "", waitsFor: [] },
    };
    return {
      ...{ id: null, version: 0, seen: draft, draft },
      ...{ conflicts: [], taken: [] },
    };
  });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (task) setEditing((now) => catchUp(now, task));
  }, [task]);
  const save = async ({ id, version, draft }: Editing) => {
    setBusy(true);
    const fields = toFields(draft);
    const saved = id
      ? await send(`tasks/${id}`, { version, ...fields }, "PUT")
      : await send("tasks", fields);
    setBusy(false);
    if (saved) onClose();
  };
  return (
    <TaskForm
      {...{ editing, busy, onClose }}
      removedBy={editing.id ? list.removed.get(editing.id) : undefined}
      onChange={setEditing}
      onSave={(editing) => void save(editing)}
    />
  );
}

interface TaskFormProps {
  editing: Editing;
  busy: boolean;
  /** Who removed the task while it was open. */
  removedBy?: string;
  onChange: (editing: Editing) => void;
  onSave: (editing: Editing) => void;
  onClose: () => void;
}

function TaskForm(props: TaskFormProps) {
  const { details, list, nameOf } = useSession();
  const { tasks } = list;
  const { editing, busy, removedBy } = props;
  const { id, draft, seen, conflicts, taken, by } = editing;
  const { onChange, onSave, onClose } = props;
  const task = tasks.find((t) => t.id === id);
  const isGone = id !== null && !task;
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const set = (news: Partial<Draft>) =>
    onChange({ ...editing, draft: { ...draft, ...news } });

  const titleOf = (id: string) =>
    tasks.find((t) => t.id === id)?.title ?? "a removed task";
  const all = new Map(tasks.map((t) => [t.id, t.waitsFor]));
  const circle = task && findCircle(all.set(task.id, draft.waitsFor), task.id);
  /** What a field says, for people. */
  const show = (field: Field, from: Draft) =>
    ({
      ...from,
      responsible: nameOf(from.responsible || null),
      agentId:
        details.agents.find((a) => a.id === from.agentId)?.name ?? "Not chosen",
      waitsFor: from.waitsFor.map((id) => `“${titleOf(id)}”`).join("\n"),
    })[field] || "Nothing";
  const canSave =
    !busy && !circle && draft.title.trim() !== "" && conflicts.length === 0;
  const others = tasks.filter((t) => t.id !== id);
  // Someone who has left stays in the list only if this task names them.
  const people = Object.keys(details.people).filter(
    (p) => details.members.includes(p) || p === draft.responsible,
  );
  return (
    <form
      className="stack"
      aria-label={id ? "Edit task" : "New task"}
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSave) return;
        // A removed task cannot come back, so this makes a new one of what the person wrote.
        const waitsFor = draft.waitsFor.filter((id) => all.has(id));
        onSave(
          isGone
            ? { ...editing, id: null, draft: { ...draft, waitsFor } }
            : editing,
        );
      }}
    >
      {isGone && (
        <p role="alert">
          {nameOf(removedBy ?? "")} removed this task while you were editing it.
          What you wrote is still here, and you can save it as a new task.
        </p>
      )}
      {!isGone && taken.length > 0 && (
        <p role="status">
          {nameOf(by ?? "")} changed this task while you were editing it. New
          here: {allOf.format(taken.map((field) => LABELS[field]))}.
        </p>
      )}
      {!isGone &&
        conflicts.map((field) => (
          <div key={field} role="alert" className="conflict">
            <p>
              You and {nameOf(by ?? "")} both changed “{LABELS[field]}”. It is
              now saved as:
            </p>
            <p className="text">{show(field, seen)}</p>
            <div className="buttons">
              <button
                type="button"
                className="button plain"
                onClick={() => onChange(settle(editing, field, "mine"))}
              >
                Keep mine
              </button>
              <button
                type="button"
                className="button plain"
                onClick={() => onChange(settle(editing, field, "theirs"))}
              >
                Use theirs
              </button>
            </div>
          </div>
        ))}
      {task?.status === "active" && (
        <p className="help">
          The agent works from what the task said when it started. To tell it
          about a change, mention it in the conversation.
        </p>
      )}
      <label>
        {LABELS.title}
        <input
          ref={first}
          value={draft.title}
          onChange={(e) => set({ title: e.target.value })}
          maxLength={200}
          required
        />
      </label>
      <label>
        {LABELS.description}
        <textarea
          value={draft.description}
          onChange={(e) => set({ description: e.target.value })}
          rows={3}
          maxLength={20_000}
        />
      </label>
      <label>
        {LABELS.checks} <span className="help">(one a line)</span>
        <textarea
          value={draft.checks}
          onChange={(e) => set({ checks: e.target.value })}
          rows={2}
        />
      </label>
      <label>
        {LABELS.responsible}
        <select
          value={draft.responsible}
          onChange={(e) => set({ responsible: e.target.value })}
        >
          <option value="">Nobody</option>
          {people.map((id) => (
            <option key={id} value={id}>
              {details.people[id]}
            </option>
          ))}
        </select>
      </label>
      <label>
        {LABELS.agentId}
        <select
          value={draft.agentId}
          onChange={(e) => set({ agentId: e.target.value })}
        >
          <option value="">Not chosen</option>
          {details.agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.isPaused ? " (paused)" : a.isReadOnly ? " (only reads)" : ""}
            </option>
          ))}
          {draft.agentId in details.formerAgents && (
            <option value={draft.agentId}>
              {details.formerAgents[draft.agentId]} (removed)
            </option>
          )}
        </select>
      </label>
      {others.length > 0 && (
        <fieldset>
          <legend>{LABELS.waitsFor}</legend>
          {others.map((t) => (
            <label key={t.id} className="choice">
              <input
                type="checkbox"
                checked={draft.waitsFor.includes(t.id)}
                onChange={(e) =>
                  set({
                    waitsFor: e.target.checked
                      ? [...draft.waitsFor, t.id]
                      : draft.waitsFor.filter((id) => id !== t.id),
                  })
                }
              />
              {t.title}
            </label>
          ))}
        </fieldset>
      )}
      {circle && <p role="alert">{explainCircle(circle.map(titleOf))}</p>}
      <label>
        {LABELS.files} <span className="help">(one a line)</span>
        <textarea
          value={draft.files}
          onChange={(e) => set({ files: e.target.value })}
          rows={2}
        />
      </label>
      <div className="buttons">
        <button className="button primary" disabled={!canSave}>
          {isGone ? "Save as a new task" : id ? "Save" : "Add"}
        </button>
        <button
          type="button"
          className="button ghost"
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
