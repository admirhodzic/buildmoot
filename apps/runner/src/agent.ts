export type AgentEvent =
  | { type: "text"; text: string }
  | {
      type: "tool";
      id: string;
      title: string;
      status: "running" | "done" | "failed";
      output: string;
    }
  /** The agent ended its turn. More follows only if it is sent another message. */
  | { type: "done"; reason: "finished" | "stopped" | "limit" | "refused" };

/**
 * What Buildmoot needs from any coding agent. Each agent gets its own adapter, and nothing else in
 * the runner knows which agent it is. Approvals and resuming come with later stages.
 */
export interface AgentAdapter {
  /** Gives the agent its task. Resolves once it has begun. */
  start(run: { cwd: string; task: string }): Promise<void>;
  /**
   * Gives the agent a message. While it works, it gets the message after its current step, or at once
   * if `interrupt` is set, which ends that step. Otherwise a new turn begins. Resolves once the agent
   * has the message.
   */
  send(text: string, options: { interrupt: boolean }): Promise<void>;
  /** Whether the agent is in the middle of a turn. */
  isWorking(): boolean;
  /** Asks the agent to stop what it is doing. Its turn then ends with "stopped". */
  interrupt(): void;
  /** Can be read once. Fails if the agent ends without finishing. */
  events(): AsyncIterable<AgentEvent>;
  /** Ends what the agent left running, so that nothing changes while its work is saved. */
  endCommands?(): Promise<void>;
}
