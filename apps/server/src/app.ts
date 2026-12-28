import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import {
  AgentUnavailable,
  CannotDelete,
  CannotPublish,
  FileNotFound,
  FileProblem,
  KeyMissing,
  KeyReused,
  NotAllowed,
  ProjectNotFound,
  RunActive,
  RunClosed,
  RunLocked,
  RunNotFound,
  SessionExists,
  SessionNotFound,
  SettingsProblem,
  TaskNotFound,
  TaskProblem,
  type Pool,
} from "@buildmoot/db";
import {
  aKeyOf,
  reportError,
  type ClientError,
  type Health,
} from "@buildmoot/shared";
import { addApi } from "./api.ts";
import { addSignIn } from "./auth.ts";
import type { Config } from "./config.ts";
import { AccountNotFound } from "./github.ts";

const WEB = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const CLIENT_ERRORS_PER_MINUTE = 60;
const HEALTH_TIMEOUT = 3000;

export function createApp(
  pool: Pool,
  config: Config,
  report = reportError,
): FastifyInstance {
  const app = Fastify({
    bodyLimit: 128 * 1024,
    // Fastify would answer a live connection that comes while it stops, but never close it, and so
    // wait for it forever. This way it is closed like the others.
    return503OnClosing: false,
  });
  app.register(fastifyCookie);
  // Browsers only listen, so nothing long is accepted from them.
  app.register(fastifyWebsocket, { options: { maxPayload: 1024 } });

  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "content-security-policy":
        "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
    });
    // Browsers name the site that sends a change or opens a live connection. Refuse other sites.
    const { origin } = request.headers;
    if (
      request.headers.upgrade
        ? origin !== config.publicUrl
        : !["GET", "HEAD"].includes(request.method) &&
          origin &&
          origin !== config.publicUrl
    ) {
      return reply
        .code(403)
        .send({ error: "This request came from another site" });
    }
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof RunActive) {
      return reply
        .code(409)
        .send({ error: "An agent is already working on this" });
    }
    if (error instanceof RunClosed) {
      return reply.code(409).send({
        error: `${error.agent} is ending this run, so it did not get your message. Send it again in a moment.`,
      });
    }
    if (error instanceof NotAllowed)
      return reply.code(403).send({ error: error.message });
    if (
      error instanceof AgentUnavailable ||
      error instanceof RunLocked ||
      error instanceof SettingsProblem ||
      error instanceof CannotDelete ||
      error instanceof CannotPublish ||
      error instanceof TaskProblem ||
      error instanceof FileProblem
    )
      return reply.code(409).send({ error: error.message });
    if (error instanceof AccountNotFound)
      return reply.code(422).send({ error: error.message });
    if (error instanceof KeyMissing) {
      return reply.code(409).send({
        error: `This workspace needs ${aKeyOf(error.provider)} first`,
      });
    }
    if (
      error instanceof SessionNotFound ||
      error instanceof ProjectNotFound ||
      error instanceof RunNotFound ||
      error instanceof TaskNotFound ||
      error instanceof FileNotFound
    ) {
      return reply.code(404).send({ error: "Not found" });
    }
    if (error instanceof SessionExists || error instanceof KeyReused) {
      return reply
        .code(409)
        .send({ error: "This was already used for something else" });
    }
    const status = error.statusCode ?? 500;
    if (status === 413)
      return reply.code(422).send({ error: "This is too large to send." });
    if (status < 500) return reply.code(status).send({ error: error.message });
    report("server", error, {
      method: request.method,
      route: request.routeOptions.url,
    });
    return reply.code(500).send({ error: "Something went wrong" });
  });

  app.get("/api/health", async (_request, reply) => {
    let health: Health;
    try {
      const { rows } = await Promise.race([
        pool.query<{ alive: boolean }>(
          "SELECT EXISTS (SELECT FROM runner WHERE last_seen_at > now() - interval '15 seconds') AS alive",
        ),
        sleep(HEALTH_TIMEOUT, undefined, { ref: false }).then(() => {
          throw new Error("The database did not answer in time");
        }),
      ]);
      health = { database: "ok", runner: rows[0]?.alive ? "ok" : "down" };
    } catch (error) {
      report("server", error, { route: "/api/health" });
      health = { database: "down", runner: "unknown" };
    }
    return reply.code(health.database === "ok" ? 200 : 503).send(health);
  });

  // Anyone can call this, so it is capped to keep one broken browser from flooding the logs.
  let windowStart = 0;
  let count = 0;
  app.post<{ Body: ClientError }>(
    "/api/client-errors",
    {
      schema: {
        body: {
          type: "object",
          required: ["message", "path"],
          additionalProperties: false,
          properties: {
            message: { type: "string", maxLength: 2000 },
            stack: { type: "string", maxLength: 20000 },
            path: { type: "string", maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      if (Date.now() - windowStart > 60_000) {
        windowStart = Date.now();
        count = 0;
      }
      if (++count > CLIENT_ERRORS_PER_MINUTE) return reply.code(429).send();
      const { message, stack, path } = request.body;
      report("web", message, { stack, path });
      return reply.code(204).send();
    },
  );

  addApi(app, pool, config, addSignIn(app, pool, config, report), report);

  // In development Vite serves the web app. A deployment serves the built files from here.
  if (existsSync(WEB)) {
    app.register(fastifyStatic, { root: WEB });
    for (const page of ["/sessions/:id", "/settings", "/settings/:part"])
      app.get(page, (_request, reply) => reply.sendFile("index.html"));
  }
  return app;
}
