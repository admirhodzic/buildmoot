import type { FastifyInstance, FastifyRequest } from "fastify";
import * as db from "@buildmoot/db";
import type { Pool } from "@buildmoot/db";
import {
  MAX_RUN_LIMIT,
  MIN_RUN_LIMIT,
  type Actor,
  type Me,
  type RepositoryChoices,
  type reportError,
  type Spending,
} from "@buildmoot/shared";
import { checkKey } from "./anthropic.ts";
import type { Config } from "./config.ts";
import { findAccount } from "./github.ts";
import { createLive } from "./live.ts";

declare module "fastify" {
  interface FastifyRequest {
    me: Me | null;
  }
}

const id = { type: "string", format: "uuid" };
const params = { type: "object", properties: { id } };
const querystring = {
  type: "object",
  properties: {
    after: { type: "integer", minimum: 0, maximum: 2 ** 31 - 1, default: 0 },
  },
};
const runParams = { type: "object", properties: { id, runId: id } };
const text = { type: "string", minLength: 1, maxLength: 20_000 };
const key = { type: "string", minLength: 1, maxLength: 200 };
/** One line, with something on it. */
const title = {
  type: "string",
  maxLength: 200,
  pattern:
    "^[^\\u0000-\\u001f\\u007f]*[^\\s\\u0000-\\u001f\\u007f][^\\u0000-\\u001f\\u007f]*$",
};
const body = (properties: object) => ({
  type: "object",
  required: Object.keys(properties),
  additionalProperties: false,
  properties,
});
const actor = (request: FastifyRequest): Actor => ({
  type: "person",
  id: request.me!.id,
});

/** Everything here needs a signed-in person. The database functions check their workspace. */
export function addApi(
  app: FastifyInstance,
  pool: Pool,
  { publicUrl, github, vault, anthropicUrl, liveEveryMs }: Config,
  whoIs: (request: FastifyRequest) => Promise<Me | null>,
  report: typeof reportError,
): void {
  const live = createLive(pool, report, liveEveryMs);
  app.addHook("preClose", () => live.close());
  app.register(async (api) => {
    api.decorateRequest("me", null);
    api.addHook("onRequest", async (request, reply) => {
      request.me = await whoIs(request);
      if (!request.me) return reply.code(401).send({ error: "Sign in first" });
    });

    api.get("/api/me", async (request) => request.me);

    api.get<{ Params: { id: string } }>(
      "/api/workspaces/:id/sessions",
      { schema: { params } },
      (request) => db.listSessions(pool, request.me!.id, request.params.id),
    );

    api.post<{
      Params: { id: string };
      Body: { sessionId: string; key: string; goal: string };
    }>(
      "/api/workspaces/:id/sessions",
      { schema: { params, body: body({ sessionId: id, key, goal: text }) } },
      (request) => {
        const { sessionId, key, goal } = request.body;
        return db.createSession(
          pool,
          { sessionId, key, actor: actor(request) },
          request.params.id,
          goal,
        );
      },
    );

    api.get<{ Params: { id: string } }>(
      "/api/sessions/:id",
      { schema: { params } },
      (request) => db.readSession(pool, request.me!.id, request.params.id),
    );

    api.get<{ Params: { id: string; runId: string } }>(
      "/api/sessions/:id/runs/:runId/changes",
      { schema: { params: runParams } },
      async (request, reply) => {
        const { id, runId } = request.params;
        const patch = await db.readChanges(pool, request.me!.id, id, runId);
        const name = `buildmoot-${runId.slice(0, 8)}.patch`;
        return reply
          .type("text/plain; charset=utf-8")
          .header("content-disposition", `attachment; filename="${name}"`)
          .send(patch);
      },
    );

    api.post<{
      Params: { id: string; runId: string };
      Body: { key: string; title: string };
    }>(
      "/api/sessions/:id/runs/:runId/pull-request",
      { schema: { params: runParams, body: body({ key, title }) } },
      (request) => {
        const { id, runId } = request.params;
        const { key, title } = request.body;
        const command = { sessionId: id, key, actor: actor(request) };
        const url = `${publicUrl}/sessions/${id}`;
        return db.requestPullRequest(pool, command, runId, title.trim(), url);
      },
    );

    api.get<{ Params: { id: string }; Querystring: { after: number } }>(
      "/api/sessions/:id/events",
      {
        schema: { params, querystring },
      },
      (request) =>
        db.readEvents(
          pool,
          request.me!.id,
          request.params.id,
          request.query.after,
        ),
    );

    api.get<{ Params: { id: string }; Querystring: { after: number } }>(
      "/api/sessions/:id/live",
      { websocket: true, schema: { params, querystring } },
      (socket, request) =>
        live.follow({
          socket,
          sessionId: request.params.id,
          after: request.query.after,
          whoIs: () => whoIs(request),
        }),
    );

    api.post<{ Params: { id: string }; Body: { key: string; text: string } }>(
      "/api/sessions/:id/messages",
      { schema: { params, body: body({ key, text }) } },
      (request) => {
        const { key, text } = request.body;
        return db.postMessage(
          pool,
          { sessionId: request.params.id, key, actor: actor(request) },
          text,
        );
      },
    );

    api.post<{
      Params: { id: string; runId: string };
      Body: { key: string; text: string; urgent: boolean };
    }>(
      "/api/sessions/:id/runs/:runId/messages",
      {
        schema: {
          params: runParams,
          body: body({ key, text, urgent: { type: "boolean" } }),
        },
      },
      (request) => {
        const { id, runId } = request.params;
        const { key, text, urgent } = request.body;
        const command = { sessionId: id, key, actor: actor(request) };
        return db.sendToRun(pool, command, runId, text, urgent);
      },
    );

    api.get<{ Params: { id: string } }>(
      "/api/workspaces/:id/people",
      { schema: { params } },
      (request) => db.listPeople(pool, request.me!.id, request.params.id),
    );

    api.post<{ Params: { id: string }; Body: { login: string } }>(
      "/api/workspaces/:id/people",
      {
        schema: {
          params,
          body: body({ login: { type: "string", pattern: "^[\\w-]{1,100}$" } }),
        },
      },
      async (request, reply) => {
        const { me, params, body } = request;
        await db.requireOwner(pool, me!.id, params.id); // before GitHub is asked
        const account = await findAccount(github.apiUrl, body.login);
        await db.invitePerson(pool, me!.id, params.id, account);
        return reply.code(204).send();
      },
    );

    api.delete<{ Params: { id: string; githubId: number } }>(
      "/api/workspaces/:id/people/:githubId",
      {
        schema: {
          params: {
            type: "object",
            properties: { id, githubId: { type: "integer" } },
          },
        },
      },
      async (request, reply) => {
        const { id, githubId } = request.params;
        await db.removeMember(pool, request.me!.id, id, githubId);
        return reply.code(204).send();
      },
    );

    api.get(
      "/api/repositories",
      async (request): Promise<RepositoryChoices> => {
        const { url, appName } = github;
        return {
          installUrl: !appName
            ? null
            : `${url}/apps/${encodeURIComponent(appName)}/installations/new`,
          choices: await db.listChoices(pool, request.me!.id),
        };
      },
    );

    api.get<{ Params: { id: string } }>(
      "/api/workspaces/:id/projects",
      { schema: { params } },
      (request) => db.listProjects(pool, request.me!.id, request.params.id),
    );

    api.post<{ Params: { id: string }; Body: { githubId: number } }>(
      "/api/workspaces/:id/projects",
      { schema: { params, body: body({ githubId: { type: "integer" } }) } },
      async (request, reply) => {
        await db.connectProject(
          pool,
          request.me!.id,
          request.params.id,
          request.body.githubId,
        );
        return reply.code(204).send();
      },
    );

    api.put<{ Params: { id: string }; Body: { setupCommand: string } }>(
      "/api/projects/:id",
      {
        schema: {
          params,
          body: body({ setupCommand: { type: "string", maxLength: 2000 } }),
        },
      },
      async (request, reply) => {
        const { setupCommand } = request.body;
        await db.setSetupCommand(
          pool,
          request.me!.id,
          request.params.id,
          setupCommand,
        );
        return reply.code(204).send();
      },
    );

    api.delete<{ Params: { id: string } }>(
      "/api/projects/:id",
      { schema: { params } },
      async (request, reply) => {
        await db.disconnectProject(pool, request.me!.id, request.params.id);
        return reply.code(204).send();
      },
    );

    api.post<{ Params: { id: string } }>(
      "/api/projects/:id/checkouts",
      { schema: { params } },
      async (request, reply) => {
        await db.requestCheckout(pool, request.me!.id, request.params.id);
        return reply.code(202).send();
      },
    );

    api.get<{ Params: { id: string } }>(
      "/api/workspaces/:id/spending",
      { schema: { params } },
      async (request): Promise<Spending> => ({
        ...(await db.readSpending(pool, request.me!.id, request.params.id)),
        canStoreKeys: vault !== null,
      }),
    );

    api.put<{ Params: { id: string }; Body: { limit: number } }>(
      "/api/workspaces/:id/run-limit",
      {
        schema: {
          params,
          body: body({
            limit: {
              type: "integer",
              minimum: MIN_RUN_LIMIT,
              maximum: MAX_RUN_LIMIT,
              multipleOf: 10_000, // whole cents
            },
          }),
        },
      },
      async (request, reply) => {
        const { limit } = request.body;
        await db.setRunLimit(pool, request.me!.id, request.params.id, limit);
        return reply.code(204).send();
      },
    );

    api.put<{ Params: { id: string }; Body: { key: string } }>(
      "/api/workspaces/:id/key",
      {
        schema: {
          params,
          body: body({
            key: { type: "string", pattern: "^[!-~]{20,300}$" },
          }),
        },
      },
      async (request, reply) => {
        const { me, params, body } = request;
        await db.requireOwner(pool, me!.id, params.id); // before anything is sent to Anthropic
        if (!vault)
          return reply.code(503).send({
            error: "This server is not set up to store keys yet",
          });
        const answer = await checkKey(anthropicUrl, body.key);
        if (answer === "refused")
          return reply
            .code(422)
            .send({ error: "Anthropic did not accept this key" });
        if (answer === "unreachable")
          return reply.code(503).send({
            error:
              "Anthropic could not check this key, so it was not saved. Please try again.",
          });
        await db.saveKey(pool, vault, me!.id, params.id, body.key);
        return reply.code(204).send();
      },
    );

    api.delete<{ Params: { id: string } }>(
      "/api/workspaces/:id/key",
      { schema: { params } },
      async (request, reply) => {
        await db.removeKey(pool, request.me!.id, request.params.id);
        return reply.code(204).send();
      },
    );

    api.post<{
      Params: { id: string };
      Body: { key: string; projectId: string; task: string };
    }>(
      "/api/sessions/:id/runs",
      { schema: { params, body: body({ key, projectId: id, task: text }) } },
      (request) => {
        const { key, projectId, task } = request.body;
        const command = {
          sessionId: request.params.id,
          key,
          actor: actor(request),
        };
        return db.startRun(pool, command, projectId, task);
      },
    );

    for (const [action, act] of [
      ["stop", db.stopRun],
      ["retry", db.retryRun],
    ] as const) {
      api.post<{
        Params: { id: string; runId: string };
        Body: { key: string };
      }>(
        `/api/sessions/:id/runs/:runId/${action}`,
        {
          schema: {
            params: runParams,
            body: body({ key }),
          },
        },
        (request) => {
          const command = {
            sessionId: request.params.id,
            key: request.body.key,
            actor: actor(request),
          };
          return act(pool, command, request.params.runId);
        },
      );
    }
  });
}
