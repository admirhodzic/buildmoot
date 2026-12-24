// Speaks the Agent Client Protocol and replays a recording, so that tests cost nothing.
// Usage: node fake-agent.ts <recording.jsonl>
// Each line is an update as the real agent sent it, or an instruction to this program:
// {"wait":true} until interrupted, {"waitMessage":true} until a message comes, {"pause":1000} milliseconds, {"echo":true}, {"fail":"message"}, {"exit":true}, or {"ignoreStop":true}.
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const recording = readFileSync(process.argv[2]!, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const send = (message: object) =>
  console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let stop = new AbortController();
let turns = 0;
let isWorking = false;
let onMessage = () => {};
const say = (text: string) =>
  send({
    method: "session/update",
    params: {
      sessionId: "fake",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
let mode = "auto"; // as the real one starts

createInterface({ input: process.stdin })
  .on("close", () => process.exit())
  .on("line", async (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
    if (method === "session/new") send({ id, result: { sessionId: "fake" } });
    if (method === "session/set_mode") {
      mode = params.modeId;
      send({ id, result: {} });
    }
    if (method === "session/cancel") stop.abort();
    if (method === "_session/steering") {
      if (!isWorking)
        return send({ id, result: { outcome: "promptRequired" } });
      send({ id, result: { outcome: "injected" } });
      say(`steered: ${params.prompt[0].text}\n`);
      onMessage();
    }
    if (method === "session/prompt") {
      const end = (answer: object) => {
        isWorking = false;
        send({ id, ...answer });
      };
      stop = new AbortController();
      isWorking = true;
      const prompted = `prompted: ${params.prompt[0].text}\n`;
      // Only the first turn replays the recording.
      if (++turns > 1) {
        say(prompted);
        return end({ result: { stopReason: "end_turn" } });
      }
      const messageCame = new Promise<void>((r) => (onMessage = r));
      if (mode !== "bypassPermissions")
        return end({ error: { code: 1, message: `mode is ${mode}` } });
      let ignoreStop = false;
      for (const entry of recording) {
        if (entry.ignoreStop) ignoreStop = true;
        if (entry.exit) process.exit(1);
        if (entry.fail) return end({ error: { code: 1, message: entry.fail } });
        if (entry.wait && !stop.signal.aborted)
          await once(stop.signal, "abort");
        if (entry.echo) say(prompted);
        if (entry.waitMessage) await messageCame;
        if (entry.pause)
          await new Promise((done) => setTimeout(done, entry.pause));
        if (stop.signal.aborted && !ignoreStop)
          return end({ result: { stopReason: "cancelled" } });
        if (entry.wait && ignoreStop) return;
        if (entry.sessionUpdate)
          send({
            method: "session/update",
            params: { sessionId: "fake", update: entry },
          });
      }
      end({ result: { stopReason: "end_turn" } });
    }
  });
