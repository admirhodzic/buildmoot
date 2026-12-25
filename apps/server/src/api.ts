import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as db from "@buildmoot/db";
import type { Pool } from "@buildmoot/db";
import {
  MAX_RUN_LIMIT,
  MIN_RUN_LIMIT,
  aKeyOf,
  providerName,
  providerOfKey,
  PROVIDERS,
  type Actor,
  type Me,
  type ProjectSettings,
  type RepositoryChoices,
  type reportError,
  type Spending,
  type SeenTask,
  type TaskFields,
} from "@buildmoot/shared";
import type { Config } from "./config.ts";
import { findAccount } from "./github.ts";
import { checkKey } from "./keys.ts";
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
const findingParams = { type: "object", properties: { id, findingId: id } };
const keyParams = {
  type: "object",
  properties: { id, provider: { enum: Object.keys(PROVIDERS) } },
};
const text = { type: "string", minLength: 1, maxLength: 20_000 };
/** Empty for a session that begins as a chat. */
const goal = { ...text, minLength: 0 };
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
const taskParams = { type: "object", properties: { id, taskId: id } };
/** Null comes first, because the check would otherwise turn it into an empty text to try the other. */
const maybe = (schema: object) => ({ anyOf: [{ type: "null" }, schema] });
const line = { type: "string", maxLength: 500 };
const taskFields = {
  title,
  description: { type: "string", maxLength: 20_000 },
  checks: { type: "array", maxItems: 50, items: line },
  responsible: maybe(id),
  agentId: maybe(id),
  waitsFor: { type: "array", maxItems: 200, items: id },
  files: { type: "array", maxItems: 200, items: line },
};
const version = { type: "integer", minimum: 1, maximum: 2 ** 31 - 1 };
const actor = (request: FastifyRequest): Actor => ({
  type: "person",
  id: request.me!.id,
});

const seenTasks = {
  ...{ type: "array", minItems: 1, maxItems: 1000 },
  items: body({ taskId: id, version }),
};
const commandOf = (
  request: FastifyRequest<{ Params: { id: string } }>,
  key: string,
) => ({ sessionId: request.params.id, key, actor: actor(request) });

/** Everything here needs a signed-in person. The database functions check their workspace. */
export function addApi(
  app: FastifyInstance,
  pool: Pool,
  { publicUrl, github, vault, urlOf, liveEveryMs }: Config,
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
      { schema: { params, body: body({ sessionId: id, key, goal }) } },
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

    const sendPatch = (reply: FastifyReply, name: string, patch: Buffer) =>
      reply
        .type("text/plain; charset=utf-8")
        .header(
          "content-disposition",
          `attachment; filename="buildmoot-${name.slice(0, 8)}.patch"`,
        )
        .send(patch);
    api.get<{
      Params: { id: string; runId: string };
      Querystring: { only?: "since" };
    }>(
      "/api/sessions/:id/runs/:runId/changes",
      {
        schema: {
          params: runParams,
          querystring: {
            type: "object",
            properties: { only: { enum: ["since"] } },
          },
        },
      },
      async (request, reply) => {
        const { params, query, me } = request;
        const { id, runId } = params;
        const onlySince = query.only === "since";
        const patch = await db.readChanges(pool, me!.id, id, runId, onlySince);
        return sendPatch(reply, runId, patch);
      },
    );
    api.get<{ Params: { id: string; runId: string } }>(
      "/api/sessions/:id/code/:runId",
      { schema: { params: runParams } },
      async (request, reply) => {
        const { id, runId } = request.params;
        const patch = await db.readCode(pool, request.me!.id, id, runId);
        return sendPatch(reply, id, patch);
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

    api.put<{ Params: { id: string }; Body: ProjectSettings }>(
      "/api/projects/:id",
      {
        schema: {
          params,
          body: body({
            setupCommand: { type: "string", maxLength: 2000 },
            checkCommand: { type: "string", maxLength: 2000 },
            autoReview: { type: "boolean" },
          }),
        },
      },
      async (request, reply) => {
        const { me, params, body } = request;
        await db.changeProject(pool, me!.id, params.id, body);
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
      "/api/workspaces/:id/agents",
      { schema: { params } },
      (request) => db.listAgents(pool, request.me!.id, request.params.id),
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

    api.put<{
      Params: { id: string; provider: string };
      Body: { key: string };
    }>(
      "/api/workspaces/:id/keys/:provider",
      {
        schema: {
          params: keyParams,
          body: body({
            key: { type: "string", pattern: "^[!-~]{20,300}$" },
          }),
        },
      },
      async (request, reply) => {
        const { me, params, body } = request;
        await db.requireOwner(pool, me!.id, params.id); // before anything is sent to the provider
        if (!vault)
          return reply.code(503).send({
            error: "This server is not set up to store keys yet",
          });
        const { provider } = params;
        const name = providerName(provider);
        const seems = providerOfKey(body.key);
        if (seems && seems !== provider)
          return reply
            .code(422)
            .send({ error: `This looks like ${aKeyOf(seems)}, not ${name}'s` });
        const answer = await checkKey(provider, urlOf(provider), body.key);
        if (answer === "refused")
          return reply
            .code(422)
            .send({ error: `${name} did not accept this key` });
        if (answer === "unreachable")
          return reply.code(503).send({
            error: `${name} could not check this key, so it was not saved. Please try again.`,
          });
        await db.saveKey(pool, vault, me!.id, params.id, provider, body.key);
        return reply.code(204).send();
      },
    );

    api.delete<{ Params: { id: string; provider: string } }>(
      "/api/workspaces/:id/keys/:provider",
      { schema: { params: keyParams } },
      async (request, reply) => {
        const { id, provider } = request.params;
        await db.removeKey(pool, request.me!.id, id, provider);
        return reply.code(204).send();
      },
    );

    api.post<{
      Params: { id: string };
      Body: { key: string; projectId: string; task: string; agentId?: string };
    }>(
      "/api/sessions/:id/runs",
      {
        schema: {
          params,
          body: {
            ...body({ key, projectId: id, task: text, agentId: id }),
            required: ["key", "projectId", "task"],
          },
        },
      },
      (request) => {
        const { key, projectId, task, agentId } = request.body;
        const command = {
          sessionId: request.params.id,
          key,
          actor: actor(request),
        };
        return db.startRun(pool, command, projectId, task, agentId);
      },
    );

    api.post<{
      Params: { id: string };
      Body: { key: string; projectId: string; agentId: string; text: string };
    }>(
      "/api/sessions/:id/plan",
      {
        schema: {
          params,
          body: body({
            ...{ key, projectId: id, agentId: id },
            text: { type: "string", maxLength: 20_000 },
          }),
        },
      },
      (request) => {
        const { key, projectId, agentId, text } = request.body;
        const command = commandOf(request, key);
        return db.startPlan(pool, command, projectId, agentId, text);
      },
    );

    api.post<{
      Params: { id: string };
      Body: { key: string; tasks: SeenTask[] };
    }>(
      "/api/sessions/:id/plan/approve",
      {
        schema: {
          params,
          body: body({
            key,
            tasks: seenTasks,
          }),
        },
      },
      (request) => {
        const { key, tasks } = request.body;
        return db.approvePlan(pool, commandOf(request, key), tasks);
      },
    );

    api.post<{
      Params: { id: string };
      Body: { key: string; tasks: SeenTask[]; projectId: string };
    }>(
      "/api/sessions/:id/plan/start",
      {
        schema: {
          params,
          body: body({ key, tasks: seenTasks, projectId: id }),
        },
      },
      (request) => {
        const { key, tasks, projectId } = request.body;
        const command = commandOf(request, key);
        return db.startTasks(pool, command, tasks, projectId);
      },
    );

    api.post<{
      Params: { id: string; taskId: string };
      Body: { key: string };
    }>(
      "/api/sessions/:id/tasks/:taskId/cancel-start",
      { schema: { params: taskParams, body: body({ key }) } },
      (request) => {
        const command = commandOf(request, request.body.key);
        return db.cancelStart(pool, command, request.params.taskId);
      },
    );

    api.post<{ Params: { id: string }; Body: { key: string } & TaskFields }>(
      "/api/sessions/:id/tasks",
      { schema: { params, body: body({ key, ...taskFields }) } },
      (request) => {
        const { key, ...fields } = request.body;
        return db.createTask(pool, commandOf(request, key), fields);
      },
    );

    api.put<{
      Params: { id: string; taskId: string };
      Body: { key: string; version: number } & TaskFields;
    }>(
      "/api/sessions/:id/tasks/:taskId",
      {
        schema: {
          params: taskParams,
          body: body({ key, version, ...taskFields }),
        },
      },
      (request) => {
        const { key, version, ...fields } = request.body;
        const command = commandOf(request, key);
        const { taskId } = request.params;
        return db.changeTask(pool, command, taskId, version, fields);
      },
    );

    api.post<{
      Params: { id: string; taskId: string };
      Body: { key: string; before: string | null; next: string | null };
    }>(
      "/api/sessions/:id/tasks/:taskId/move",
      {
        schema: {
          params: taskParams,
          body: body({ key, before: maybe(id), next: maybe(id) }),
        },
      },
      (request) => {
        const { key, before, next } = request.body;
        const command = commandOf(request, key);
        return db.moveTask(pool, command, request.params.taskId, before, next);
      },
    );

    api.post<{
      Params: { id: string; taskId: string };
      Body: { key: string; version: number };
    }>(
      "/api/sessions/:id/tasks/:taskId/remove",
      { schema: { params: taskParams, body: body({ key, version }) } },
      (request) => {
        const { key, version } = request.body;
        const command = commandOf(request, key);
        return db.removeTask(pool, command, request.params.taskId, version);
      },
    );

    api.post<{
      Params: { id: string; taskId: string };
      Body: { key: string; version: number; projectId: string };
    }>(
      "/api/sessions/:id/tasks/:taskId/start",
      {
        schema: {
          params: taskParams,
          body: body({ key, version, projectId: id }),
        },
      },
      (request) => {
        const { key, version, projectId } = request.body;
        const command = commandOf(request, key);
        const { taskId } = request.params;
        return db.startTask(pool, command, taskId, version, projectId);
      },
    );

    api.post<{ Params: { id: string }; Body: { key: string } }>(
      "/api/sessions/:id/stop",
      { schema: { params, body: body({ key }) } },
      (request) => db.stopAllRuns(pool, commandOf(request, request.body.key)),
    );

    api.post<{
      Params: { id: string; runId: string };
      Body: { key: string; text: string; findings: string[] };
    }>(
      "/api/sessions/:id/runs/:runId/revise",
      {
        schema: {
          params: runParams,
          body: body({
            ...{ key, text: { type: "string", maxLength: 20_000 } },
            findings: { type: "array", maxItems: 100, items: id },
          }),
        },
      },
      (request) => {
        const { key, text, findings } = request.body;
        const command = commandOf(request, key);
        const { runId } = request.params;
        return db.reviseWork(pool, command, runId, text, findings);
      },
    );

    api.post<{
      Params: { id: string; findingId: string };
      Body: { key: string };
    }>(
      "/api/sessions/:id/findings/:findingId/dismiss",
      { schema: { params: findingParams, body: body({ key }) } },
      (request) => {
        const command = commandOf(request, request.body.key);
        return db.dismissFinding(pool, command, request.params.findingId);
      },
    );

    for (const [action, act] of [
      ["stop", db.stopRun],
      ["retry", db.retryRun],
      ["approve", db.approveWork],
      ["withdraw", db.withdrawApproval],
      ["review", db.requestReview],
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
