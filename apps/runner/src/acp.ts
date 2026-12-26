// Speaks the Agent Client Protocol: https://agentclientprotocol.com
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { AgentAdapter, AgentEvent } from "./agent.ts";
import type { SandboxProcess } from "./sandbox.ts";

const MAX_OUTPUT = 8 * 1024;
const REASONS: Record<string, "finished" | "stopped" | "limit" | "refused"> = {
  end_turn: "finished",
  cancelled: "stopped",
  max_tokens: "limit",
  max_turn_requests: "limit",
  refusal: "refused",
};

/** The message is in the conversation already, so it is not repeated. */
const LATE = "The message above came while you were finishing. Handle it now.";

interface AcpOptions {
  /** The agent's own settings for a new session. */
  meta?: object;
  /** Set for every session, because an agent's default can be to run things without asking. */
  mode: string;
  /** For agents that would otherwise ask a model for a title. */
  title?: string;
  /** For agents whose commands can go on after a stop. */
  endCommands?: () => Promise<void>;
  /** For agents that take no message during a turn through the protocol itself. */
  steering?: {
    /** Gives the agent a message after its current step, if the turn goes on. Returns the message's id. */
    give(sessionId: string, text: string): Promise<string>;
    /** Whether the model got all of these. */
    hasSeen(sessionId: string, ids: string[]): Promise<boolean>;
  };
}

export function createAcpAdapter(
  agent: SandboxProcess,
  { meta, mode, title, endCommands, steering }: AcpOptions,
): AgentAdapter {
  const events = new PassThrough({ objectMode: true, highWaterMark: 1000 });
  events.on("error", () => {}); // whoever reads the events gets it too
  const emit = (event: AgentEvent) => void events.write(event);
  const waiting = new Map<
    number,
    { resolve: (result: any) => void; reject: (error: Error) => void }
  >();
  const tools = new Map<string, AgentEvent & { type: "tool" }>();
  let lastId = 0;
  let sessionId = "";
  let interrupted = false;
  let turn: Promise<void> | null = null; // while the agent works
  let redirecting = false;
  let steered: string[] = []; // sent during this turn
  let ended: Error | undefined;
  let mayHaveLeft = false; // commands that go on although the agent is done
  let given: string[] = []; // messages of this turn that the model may not have got
  /** Begins another turn if a message came too late for this one. */
  const goOn = async () => {
    const ids = given.splice(0);
    if (!ids.length || interrupted) return false;
    if (await steering!.hasSeen(sessionId, ids)) return false;
    emit({ type: "text", text: "\n\n" });
    beginTurn(LATE);
    return true;
  };
  const clean = async () => {
    if (mayHaveLeft) await endCommands?.();
    mayHaveLeft = false;
  };

  const send = (message: object) =>
    void agent.input.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
    );
  const call = (method: string, params: object) =>
    new Promise<any>((resolve, reject) => {
      if (ended) return reject(ended);
      waiting.set(++lastId, { resolve, reject });
      send({ id: lastId, method, params });
    });
  const cancel = () =>
    send({ method: "session/cancel", params: { sessionId } });

  createInterface({ input: agent.output }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return; // not part of the protocol
    }
    if (message.method) return receive(message);
    const caller = waiting.get(message.id);
    waiting.delete(message.id);
    const { error } = message;
    if (error) {
      const details = error.data?.details ?? error.data?.message;
      caller?.reject(new AgentError(details ?? error.message));
    } else caller?.resolve(message.result);
  });
  void agent.closed.then((errors) => {
    ended = new Error(`The agent ended unexpectedly: ${errors}`);
    for (const { reject } of waiting.values()) reject(ended);
    waiting.clear();
  });

  function receive({ id, method, params }: any) {
    if (method === "session/update") return update(params.update);
    if (id === undefined) return;
    if (method === "session/request_permission") {
      // The sandbox is the limit in this stage, so whatever is possible inside it is allowed.
      const option = params.options.find((o: any) => o.kind === "allow_once");
      const outcome =
        option && !interrupted
          ? { outcome: "selected", optionId: option.optionId }
          : { outcome: "cancelled" };
      return send({ id, result: { outcome } });
    }
    send({ id, error: { code: -32601, message: "Not supported" } });
  }

  function update(u: any) {
    if (u.sessionUpdate === "agent_message_chunk") {
      if (u.content.type === "text" && u.content.text)
        emit({ type: "text", text: u.content.text });
      return;
    }
    if (
      u.sessionUpdate !== "tool_call" &&
      u.sessionUpdate !== "tool_call_update"
    )
      return;
    const before = tools.get(u.toolCallId);
    const text = (u.content ?? [])
      .flatMap((c: any) => (c.type === "content" ? [c.content.text ?? ""] : []))
      .join("\n");
    const tool = {
      type: "tool" as const,
      id: u.toolCallId,
      title: (u.title ?? before?.title ?? "Working").slice(0, 500),
      status:
        u.status === "completed"
          ? ("done" as const)
          : u.status === "failed"
            ? ("failed" as const)
            : (before?.status ?? "running"),
      output: text ? text.slice(-MAX_OUTPUT) : (before?.output ?? ""),
    };
    tools.set(tool.id, tool);
    // Agents repeat themselves while they fill in the details.
    if (tool.title !== before?.title || tool.status !== before?.status)
      emit(tool);
  }

  const say = (text: string) => ({
    sessionId,
    prompt: [{ type: "text", text }],
  });
  function beginTurn(text: string) {
    steered = [];
    mayHaveLeft = true;
    turn = call("session/prompt", say(text))
      .then(async ({ stopReason }) => {
        if (stopReason === "cancelled") await clean();
        if (!redirecting && (await goOn())) return;
        turn = null;
        // After a redirection the next turn follows at once, so nothing has ended.
        if (!redirecting || interrupted)
          emit({ type: "done", reason: REASONS[stopReason] ?? "finished" });
      })
      .catch((error) => {
        turn = null;
        events.destroy(error);
      });
  }

  return {
    async start({ cwd, task }) {
      await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const session = await call("session/new", {
        cwd,
        mcpServers: [],
        _meta: meta,
      });
      sessionId = session.sessionId;
      await call("session/set_mode", { sessionId, modeId: mode });
      if (title) await call("session/set_title", { sessionId, title });
      beginTurn(task);
      if (interrupted) cancel();
    },
    async send(text, { interrupt }) {
      let next = text;
      if (turn && interrupt) {
        redirecting = true;
        given = [];
        cancel();
        await turn;
        redirecting = false;
        // The agent may not have come to these yet, so it gets them again.
        next = [...steered, text].join("\n");
      } else if (turn && steering) {
        given.push(await steering.give(sessionId, text));
        steered.push(text);
        // It may have ended meanwhile. The message is in the conversation then, but nobody works on it.
        if (turn === null) await goOn();
        return;
      } else if (turn) {
        const { outcome } = await call("_session/steering", {
          ...say(text),
          _meta: { steering: { idleBehavior: "promptRequired" } },
        });
        if (outcome !== "promptRequired") return void steered.push(text);
        await turn; // it ended just before the message came
      }
      if (interrupted || events.destroyed)
        throw new Error("The agent was stopped");
      emit({ type: "text", text: "\n\n" }); // keeps the two answers apart
      beginTurn(next);
    },
    isWorking: () => turn !== null,
    interrupt() {
      interrupted = true;
      if (sessionId) cancel();
    },
    events: () => events,
    endCommands: clean,
  };
}

/** The agent said what went wrong, in words that people can read. */
export class AgentError extends Error {}
