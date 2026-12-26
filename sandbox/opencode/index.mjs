// Runs inside OpenCode as its plugin. OpenCode refuses a second prompt during a turn over the Agent
// Client Protocol, but a plugin can give it one before the next request to the model. The runner sends
// each call through a socket: one JSON object in, and one out. See apps/runner/src/opencode.ts.
import { rmSync } from "node:fs";
import net from "node:net";

const PATH = "/tmp/buildmoot-opencode.sock";
const CALLS = {
  /** Without `resume`, a message that comes too late does not start work that nobody follows. */
  give: (session, { sessionID, text }) =>
    session
      .prompt({ sessionID, text, delivery: "steer", resume: false })
      .then(({ id }) => id),
  /** Whether the model has got all of these messages. */
  hasSeen: async (session, { sessionID, ids }) => {
    const context = JSON.stringify(await session.context({ sessionID }));
    return ids.every((id) => context.includes(id));
  },
};

export default {
  id: "buildmoot",
  async setup({ session }) {
    rmSync(PATH, { force: true });
    net
      .createServer({ allowHalfOpen: true }, (socket) => {
        let text = "";
        socket.on("error", () => {});
        socket.on("data", (chunk) => (text += chunk));
        socket.on("end", async () => {
          let answer;
          try {
            const { call, input } = JSON.parse(text);
            answer = { result: await CALLS[call](session, input) };
          } catch (error) {
            answer = { error: String(error?.message ?? error) };
          }
          socket.end(JSON.stringify(answer));
        });
      })
      .listen(PATH);
  },
};
