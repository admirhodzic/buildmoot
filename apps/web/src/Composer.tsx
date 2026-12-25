import { useEffect, useRef, useState } from "react";
import { mentionedAgents, type Agent } from "@buildmoot/shared";
import { useSession } from "./context.ts";
import type { Run } from "./conversation.ts";
import { nameOf, NEW_TASK, recipientOf } from "./recipient.ts";
import { ProjectChoice } from "./Sessions.tsx";
import { Action, Avatar } from "./ui.tsx";

interface ComposerProps {
  /** The runs that wait or work. */
  active: Run[];
  /** Set when someone asks to write to a run. */
  address: { run: Run } | null;
}

/** Where people write to each other and to agents. */
export function Composer({ active: all, address }: ComposerProps) {
  const session = useSession();
  const { details, list, projects, project, missingFor } = session;
  const { tasks } = list;
  const [text, setText] = useState("");
  const mentioned = mentionedAgents(text, details.agents);
  const agent = mentioned[0];
  const its = all.filter(
    (run) =>
      !run.reviews && run.agent.toLowerCase() === agent?.name.toLowerCase(),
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
    if (mentioned.length > 1) return "Mention one agent at a time.";
    if (recipient.kind === "unclear")
      return `${agent.name} works on several tasks. Choose which one this is for.`;
    if (recipient.kind === "ended")
      return "The run that this was for has ended. Choose where it goes now.";
    if (!active) return missingFor(agent);
    return active.stopping
      ? `${agent.name} is stopping. You can send this in a moment.`
      : null;
  };
  const obstacle = agent && obstacleFor(agent);
  const canSend = text.trim() !== "" && !obstacle;

  // What is shown as the recipient decides where this goes. If a run ends or begins at the same
  // moment, the backend refuses it, and the person sees the new recipient before sending again.
  const submit = async (urgent = false) => {
    if (!canSend || busy.current) return;
    busy.current = true;
    const worked = !agent
      ? await session.send("messages", { text })
      : active
        ? await session.send(`runs/${active.runId}/messages`, { text, urgent })
        : project &&
          (await session.send("runs", {
            ...{ projectId: project.id, agentId: agent.id, task: text },
          }));
    busy.current = false;
    if (!worked) return;
    setText("");
    setPicked(undefined);
  };
  const busy = useRef(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const mention = (name: string) => {
    setText(`@${name} ${text}`);
    box.current?.focus();
  };
  useEffect(() => {
    if (!address) return;
    const { agent: name, runId } = address.run;
    const its = details.agents.find(
      (a) => a.name.toLowerCase() === name.toLowerCase(),
    );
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
        placeholder={`Write to people, or mention ${details.agents.map(({ name }) => `@${name}`).join(" or ")} to give a task`}
        value={text}
        onChange={(e) => setText(e.target.value)}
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
      <div className="writer-bar">
        {!agent &&
          details.agents.map(({ id, name }) => (
            <button
              key={id}
              type="button"
              className="button ghost"
              onClick={() => mention(name)}
            >
              <Avatar name={name} isAgent />@{name}
            </button>
          ))}
        {agent && mentioned.length === 1 && (its.length > 0 || !shown) && (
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
        {agent && recipient.kind === NEW_TASK && projects.length > 1 && (
          <ProjectChoice
            projects={projects}
            value={project?.id}
            onChange={session.setProject}
          />
        )}
        <span className="space" />
        {agent && active && (
          <Action
            disabled={!canSend}
            title="The agent drops its current step to read this"
            onClick={() => submit(true)}
          >
            Interrupt
          </Action>
        )}
        <button
          className="button primary"
          disabled={!canSend || Boolean(agent && !active && !project)}
        >
          {agent ? `Send to ${agent.name}` : "Send to people"}
        </button>
      </div>
      <p id="composer-help" role="status" className="help">
        {agent
          ? (obstacle ??
            (active
              ? `Adds to ${nameOf(active, tasks)}. ${agent.name} reads it after its current step.`
              : `Starts a new task in ${project?.fullName ?? "the repository"}. You will own it.`))
          : "No agent acts on this, unless you mention it."}
      </p>
    </form>
  );
}
