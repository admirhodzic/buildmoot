import { useEffect, useRef, useState } from "react";
import { useSession } from "./context.ts";
import type { Run } from "./conversation.ts";
import { Icon } from "./icons.tsx";
import { nameOf } from "./recipient.ts";
import { Action, Menu } from "./ui.tsx";

/** Whose run it is, and whether only they can steer it. */
export function Owner({ run }: { run: Run }) {
  const { nameOf: person } = useSession();
  if (run.end) return null;
  return (
    <span className="help owner">
      {run.isLocked && <Icon name="lock" />}
      {run.isLocked ? "Locked by" : "Owned by"} {person(run.owner)}
    </span>
  );
}

/** What the owner decides about a run that is not over. An admin can help out when the owner is away. */
export function OwnerMenu({ run }: { run: Run }) {
  const { me, role, canWork, send } = useSession();
  const [isChoosing, setChoosing] = useState(false);
  const isMine = canWork && run.owner === me.id;
  if (run.end || !(isMine || role === "admin")) return null;
  const path = `runs/${run.runId}`;
  return (
    <>
      <Menu label={`More about ${run.agent}’s run`}>
        {run.isLocked ? (
          <button onClick={() => void send(`${path}/unlock`)}>
            Unlock, so that others can steer it
          </button>
        ) : (
          isMine && (
            <button onClick={() => void send(`${path}/lock`)}>
              Lock, so that only you can steer it
            </button>
          )
        )}
        <button onClick={() => setChoosing(true)}>Hand over…</button>
      </Menu>
      {isChoosing && <HandOver run={run} onClose={() => setChoosing(false)} />}
    </>
  );
}

function HandOver({ run, onClose }: { run: Run; onClose: () => void }) {
  const { details, me, nameOf: person, list, send, reload } = useSession();
  const dialog = useRef<HTMLDialogElement>(null);
  const [chosen, setChosen] = useState("");
  const people = details.editors.filter((id) => id !== run.owner);
  // Someone may have got another role since the page was opened.
  useEffect(() => {
    dialog.current?.showModal();
    reload();
  }, []);
  const close = () => {
    dialog.current?.close(); // gives the focus back
    onClose();
  };
  const to = people.includes(chosen) ? chosen : (people[0] ?? "");
  return (
    <dialog
      ref={dialog}
      aria-labelledby="hand-over-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="stack">
        <h2 id="hand-over-title">Hand over this run</h2>
        <p>
          {run.agent} works on {nameOf(run, list.tasks)}. The new owner answers
          its questions and settles contradictions.
          {run.isLocked && " It stays locked, for the new owner alone."}
        </p>
        {people.length ? (
          <label>
            New owner
            <select value={to} onChange={(e) => setChosen(e.target.value)}>
              {people.map((id) => (
                <option key={id} value={id}>
                  {person(id)}
                  {id === me.id && " (you)"}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p>Nobody else in this workspace can own a run.</p>
        )}
        <div className="buttons end">
          <Action onClick={close}>Cancel</Action>
          <Action
            look="primary"
            disabled={!to}
            onClick={async () => {
              await send(`runs/${run.runId}/hand-over`, { to });
              close();
            }}
          >
            Hand over
          </Action>
        </div>
      </div>
    </dialog>
  );
}
