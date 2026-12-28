export * from "./agents.ts";
export * from "./models.ts";
export * from "./events.ts";
export * from "./files.ts";
export * from "./mentions.ts";
export * from "./names.ts";
export * from "./people.ts";
export * from "./projects.ts";
export * from "./roles.ts";
export * from "./spending.ts";
export { planId, readPlan, type Plan, type Planning } from "./plan.ts";
export * from "./review.ts";
export * from "./tasks.ts";

/** What `GET /api/health` returns. */
export interface Health {
  database: "ok" | "down";
  runner: "ok" | "down" | "unknown";
}

/** What the browser sends to `POST /api/client-errors`. */
export interface ClientError {
  message: string;
  stack?: string;
  /** Path only, so that query strings never reach the logs. */
  path: string;
}

/** Every service reports unexpected errors as one JSON line, so any log collector can pick them up. */
export function reportError(
  service: string,
  error: unknown,
  context: object = {},
): void {
  const { message, stack } =
    error instanceof Error ? error : new Error(String(error));
  console.error(
    JSON.stringify({
      level: "error",
      time: new Date().toISOString(),
      service,
      message,
      stack,
      ...context,
    }),
  );
}
