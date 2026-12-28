import { useEffect, useRef, useState } from "react";
import { mentionedAgents, type Agent, type FileRef } from "@buildmoot/shared";
import { messageOf } from "./api.ts";
import { useSession } from "./context.ts";
import type { Run } from "./conversation.ts";
import {
  FilePicker,
  pasteInto,
  PickedFiles,
  useAttachments,
  useDrop,
} from "./Files.tsx";
import { nameOf, NEW_TASK, recipientOf } from "./recipient.ts";
import { ProjectChoice } from "./Sessions.tsx";
import { Action, Avatar } from "./ui.tsx";

interface ComposerProps {
  /** The runs that wait or work. */
  active: Run[];
  /** Set when someone asks to write to a run. */
  address: { run: Run } | null;
}

/** An agent can have had another name when the run began. */
const isWorkOf = (run: Run, agent: Agent) =>
  run.agentId
    ? run.agentId === agent.id
    : run.agent.toLowerCase() === agent.name.toLowerCase();

/** Where people write to each other and to agents. */
export function Composer({ active: all, address }: ComposerProps) {
  const session = useSession();
  const { details, list, projects, project, missingFor, canWork } = session;
  const { tasks } = list;
  const [text, setText] = useState("");
  const agents = canWork ? details.agents.filter((a) => !a.isPaused) : [];
  const mentioned = mentionedAgents(text, details.agents);
  const agent = mentioned[0];
  const its = all.filter(
    (run) => !run.reviews && agent && isWorkOf(run, agent),
  );
  // Once a recipient is shown it stays, so that a run that ends or begins while someone writes does
  // not send their words elsewhere.
  const [picked, setPicked] = useState<{ agentId: string; to: string }>();
  const choice = picked?.agentId === agent?.id ? picked?.to : undefined;
  const recipient = recipientOf(its, choice);
  const active = recipient.kind === "run" ? recipient.run : undefined;
  const shown =
    active?.runId ?? (recipient.kind === NEW_TASK ? NEW_TASK : undefined);
  useEffect(() => {
    if (!agent) setPicked(undefined);
    else if (!choice && shown) setPicked({ agentId: agent.id, to: shown });
  }, [agent?.id, choice, shown]);
  const obstacleFor = (agent: Agent) => {
    if (!canWork)
      return `Viewers cannot give agents work. Take out “@${agent.name}” to write to people.`;
    if (mentioned.length > 1) return "Mention one agent at a time.";
    if (recipient.kind === "unclear")
      return `${agent.name} works on several tasks. Choose which one this is for.`;
    if (recipient.kind === "ended")
      return "The run that this was for has ended. Choose where it goes now.";
    if (!active) return missingFor(agent);
    if (!session.maySteer(active)) {
      const owner = session.nameOf(active.owner);
      return `${owner} locked this run, so only ${owner} can write to ${agent.name}. Take out “@${agent.name}” to write to people.`;
    }
    return active.stopping
      ? `${agent.name} is stopping. You can send this in a moment.`
      : null;
  };
  const obstacle = agent && obstacleFor(agent);
  const attached = useAttachments();
  const hasFiles = attached.picked.length > 0;
  const canSend = (text.trim() !== "" || hasFiles) && !obstacle;

  // What is shown as the recipient decides where this goes. If a run ends or begins at the same
  // moment, the backend refuses it, and the person sees the new recipient before sending again.
  const submit = async (urgent = false) => {
    if (!canSend || busy.current) return;
    busy.current = true;
    setSending(true);
    const worked = await give(urgent);
    busy.current = false;
    setSending(false);
    if (!worked) return;
    setText("");
    attached.clear();
    setPicked(undefined);
  };
  /** Resolves to whether everything arrived. */
  const give = async (urgent: boolean) => {
    if (agent && !active && project === undefined) return false;
    let files: FileRef[];
    try {
      files = await attached.upload(details.id, text.trim() !== "");
    } catch (error) {
      session.fail(messageOf(error));
      return false;
    }
    if (!text.trim()) return true; // that these files are here now says enough
    if (!agent) return session.send("messages", { text, files });
    if (active)
      return session.send(`runs/${active.runId}/messages`, {
        ...{ text, urgent, files },
      });
    return session.send("runs", {
      ...{ projectId: project?.id ?? null, agentId: agent.id },
      ...{ task: text, files },
    });
  };
  const busy = useRef(false);
  const [isSending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useDrop(box, ".talk", canWork ? attached.add : () => {});
  const mention = (name: string) => {
    setText(`@${name} ${text}`);
    box.current?.focus();
  };
  useEffect(() => {
    if (!address) return;
    const { runId } = address.run;
    const its = details.agents.find((a) => isWorkOf(address.run, a));
    if (!its) return;
    if (!mentioned.some((a) => a.id === its.id)) mention(its.name);
    setPicked({ agentId: its.id, to: runId });
    box.current?.focus();
  }, [address]);

  return (
    <form
      className="writer composer"
      onFocus={session.reloadProjects}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        ref={box}
        aria-label="Message"
        placeholder={
          agents.length
            ? `Write to people, or mention ${agents
                .slice(0, 3)
                .map(({ name }) => `@${name}`)
                .join(" or ")} to give a task`
            : "Write to people"
        }
        value={text}
        onChange={(e) => setText(e.target.value)}
        onPaste={canWork ? pasteInto(attached) : undefined}
        onKeyDown={(e) => {
          // On a touch screen, Enter begins a new line as people expect there.
          const isSend =
            e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing;
          if (!isSend || matchMedia("(pointer: coarse)").matches) return;
          e.preventDefault();
          void submit();
        }}
        rows={2}
        maxLength={20_000}
        aria-describedby="composer-help"
      />
      <PickedFiles {...attached} />
      <div className="writer-bar">
        {canWork && (
          <FilePicker
            label="Attach files"
            look="ghost"
            onFiles={attached.add}
          />
        )}
        {!agent &&
          agents.map(({ id, name }) => (
            <button
              key={id}
              type="button"
              className="button ghost"
              onClick={() => mention(name)}
            >
              <Avatar name={name} isAgent />@{name}
            </button>
          ))}
        {canWork &&
          agent &&
          mentioned.length === 1 &&
          (its.length > 0 || !shown) && (
            <select
              aria-label="Goes to"
              value={shown ?? ""}
              onChange={(e) =>
                setPicked({ agentId: agent.id, to: e.target.value })
              }
            >
              {!shown && (
                <option value="" disabled>
                  Choose a task…
                </option>
              )}
              {its.map((run) => (
                <option key={run.runId} value={run.runId}>
                  {nameOf(run, tasks)}
                  {run.stopping
                    ? " (stopping)"
                    : run.isTaken
                      ? " (working)"
                      : " (in line)"}
                </option>
              ))}
              <option value={NEW_TASK}>A new task</option>
            </select>
          )}
        {canWork &&
          agent &&
          recipient.kind === NEW_TASK &&
          projects.length > 0 && (
            <ProjectChoice
              projects={projects}
              value={project && project.id}
              onChange={session.setProject}
            />
          )}
        <span className="space" />
        {agent && active && (
          <Action
            disabled={!canSend || isSending}
            title="The agent drops its current step to read this"
            onClick={() => submit(true)}
          >
            Interrupt
          </Action>
        )}
        <button
          className="button primary"
          disabled={
            !canSend ||
            isSending ||
            Boolean(agent && !active && project === undefined)
          }
        >
          {isSending
            ? "Sending…"
            : agent
              ? `Send to ${agent.name}`
              : text.trim() || !hasFiles
                ? "Send to people"
                : "Add to the files"}
        </button>
      </div>
      <p id="composer-help" role="status" className="help">
        {agent
          ? (obstacle ??
            (active
              ? `Adds to ${nameOf(active, tasks)}. ${agent.name} reads it after its current step.`
              : `Starts a new task ${project === null ? "with the session’s files" : `in ${project?.fullName ?? "the repository"}`}. You will own it.`))
          : canWork
            ? "No agent acts on this, unless you mention it."
            : "Everyone in the session sees this. Agents do not act on it."}
      </p>
    </form>
  );
}
