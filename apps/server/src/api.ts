import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as db from "@buildmoot/db";
import type { Pool } from "@buildmoot/db";
import {
  MAX_RUN_LIMIT,
  MIN_RUN_LIMIT,
  AGENT_NAME,
  LIMIT_STEP,
  MAX_CONTEXT,
  MAX_INSTRUCTIONS,
  MAX_PRICE,
  MIN_CONTEXT,
  tidyAddress,
  type AgentSettings,
  type ModelSettings,
  aKeyOf,
  lookOf,
  MAX_FILE,
  MAX_FILES,
  MAX_TEXT,
  providerName,
  providerOfKey,
  PROVIDERS,
  type Actor,
  type FileRef,
  type Me,
  type ProjectSettings,
  type RepositoryChoices,
  type reportError,
  type Role,
  ROLES,
  type Spending,
  type SeenTask,
  type TaskFields,
  typeOf,
} from "@buildmoot/shared";
import type { Config } from "./config.ts";
import { findAccount } from "./github.ts";
import { checkKey, checkModel } from "./keys.ts";
import { createLive } from "./live.ts";
import { createNaming } from "./naming.ts";

declare module "fastify" {
  interface FastifyRequest {
    me: Me | null;
  }
}

const id = { type: "string", format: "uuid" };
const role = { enum: [...ROLES] };
const params = { type: "object", properties: { id } };
const querystring = {
  type: "object",
  properties: {
    after: { type: "integer", minimum: 0, maximum: 2 ** 31 - 1, default: 0 },
  },
};
const personParams = {
  type: "object",
  properties: { id, githubId: { type: "integer" } },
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
const fileParams = { type: "object", properties: { id, fileId: id } };
const fileRefs = {
  ...{ type: "array", maxItems: MAX_FILES },
  items: body({ fileId: id, version }),
};
/** Some of the fields may be left out. */
const loose = (properties: object, ...optional: string[]) => ({
  ...body(properties),
  required: Object.keys(properties).filter((name) => !optional.includes(name)),
});
const runLimit = {
  ...{ type: "integer", minimum: MIN_RUN_LIMIT, maximum: MAX_RUN_LIMIT },
  multipleOf: LIMIT_STEP,
};
const agentSettings = body({
  name: { type: "string", pattern: AGENT_NAME },
  provider: { type: "string", maxLength: 100 },
  model: maybe({ type: "string", maxLength: 200 }),
  instructions: { type: "string", maxLength: MAX_INSTRUCTIONS },
  limit: maybe(runLimit),
  isReadOnly: { type: "boolean" },
  isPaused: { type: "boolean" },
});
const price = { type: "integer", minimum: 0, maximum: MAX_PRICE };
const apiKey = { type: "string", pattern: "^[!-~]{1,300}$" };
const modelSettings = {
  name: { ...title, maxLength: 60 },
  url: { type: "string", maxLength: 500 },
  model: { type: "string", pattern: "^[\\w.:/@+-]{1,200}$" },
  host: maybe({ type: "string", pattern: "^[\\w./-]{1,100}$" }),
  prices: body({ input: price, cached: price, output: price }),
  context: { type: "integer", minimum: MIN_CONTEXT, maximum: MAX_CONTEXT },
};
type ModelBody = ModelSettings & { key: string | null };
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
  { publicUrl, github, vault, urlOf, network, liveEveryMs }: Config,
  whoIs: (request: FastifyRequest) => Promise<Me | null>,
  report: typeof reportError,
): void {
  const live = createLive(pool, report, liveEveryMs);
  const naming = createNaming(pool, { vault, urlOf }, report);
  app.addHook("preClose", async () => {
    await Promise.all([live.close(), naming.close()]);
  });
  /** Passes on what a command returned. What was said may tell what the session is about. */
  const said = async <T>(sessionId: string, command: Promise<T>) => {
    const result = await command;
    naming.consider(sessionId);
    return result;
  };
  app.register(async (api) => {
    api.decorateRequest("me", null);
    api.addHook("onRequest", async (request, reply) => {
      request.me = await whoIs(request);
      if (!request.me) return reply.code(401).send({ error: "Sign in first" });
    });

    // Files, and what people type in them. Each route says how long these can be.
    api.addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer" },
      (_request, content, done) => done(null, content),
    );

    api.get("/api/me", async (request) => request.me);

    api.get<{ Params: { id: string } }>(
      "/api/workspaces/:id/sessions",
      { schema: { params } },
      (request) => db.listSessions(pool, request.me!.id, request.params.id),
    );

    api.post<{
      Params: { id: string };
      Body: {
        sessionId: string;
        key: string;
        goal: string;
        withoutRepository?: boolean;
      };
    }>(
      "/api/workspaces/:id/sessions",
      {
        schema: {
          params,
          body: loose(
            {
              ...{ sessionId: id, key, goal },
              withoutRepository: { type: "boolean" },
            },
            "withoutRepository",
          ),
        },
      },
      (request) => {
        const { sessionId, key, goal, withoutRepository } = request.body;
        const command = { sessionId, key, actor: actor(request) };
        const { id } = request.params;
        return said(
          sessionId,
          db.createSession(pool, command, id, goal, withoutRepository),
        );
      },
    );

    api.get<{ Params: { id: string } }>(
      "/api/sessions/:id",
      { schema: { params } },
      (request) => db.readSession(pool, request.me!.id, request.params.id),
    );

    api.put<{ Params: { id: string }; Body: { key: string; name: string } }>(
      "/api/sessions/:id/name",
      {
        schema: {
          params,
          body: body({ key, name: { ...title, maxLength: 100 } }),
        },
      },
      (request) => {
        const { key, name } = request.body;
        return db.renameSession(pool, commandOf(request, key), name);
      },
    );

    api.delete<{ Params: { id: string } }>(
      "/api/sessions/:id",
      { schema: { params } },
      async (request, reply) => {
        await db.deleteSession(pool, request.me!.id, request.params.id);
        return reply.code(204).send();
      },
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

    api.post<{
      Params: { id: string };
      Body: { key: string; text: string; files?: FileRef[] };
    }>(
      "/api/sessions/:id/messages",
      {
        schema: {
          params,
          body: loose({ key, text, files: fileRefs }, "files"),
        },
      },
      (request) => {
        const { key, text, files } = request.body;
        const command = commandOf(request, key);
        return said(
          command.sessionId,
          db.postMessage(pool, command, text, files),
        );
      },
    );

    api.post<{
      Params: { id: string; runId: string };
      Body: {
        key: string;
        text: string;
        urgent: boolean;
        files?: FileRef[];
      };
    }>(
      "/api/sessions/:id/runs/:runId/messages",
      {
        schema: {
          params: runParams,
          body: loose(
            { key, text, urgent: { type: "boolean" }, files: fileRefs },
            "files",
          ),
        },
      },
      (request) => {
        const { id, runId } = request.params;
        const { key, text, urgent, files } = request.body;
        const command = { sessionId: id, key, actor: actor(request) };
        return db.sendToRun(pool, command, runId, text, urgent, files);
      },
    );

    api.get<{ Params: { id: string } }>(
      "/api/workspaces/:id/people",
      { schema: { params } },
      (request) => db.listPeople(pool, request.me!.id, request.params.id),
    );

    api.post<{ Params: { id: string }; Body: { login: string; role: Role } }>(
      "/api/workspaces/:id/people",
      {
        schema: {
          params,
          body: body({
            login: { type: "string", pattern: "^[\\w-]{1,100}$" },
            role,
          }),
        },
      },
      async (request, reply) => {
        const { me, params, body } = request;
        await db.requireRole(pool, me!.id, params.id, "admin"); // before GitHub is asked
        const account = await findAccount(github.apiUrl, body.login);
        await db.invitePerson(pool, me!.id, params.id, account, body.role);
        return reply.code(204).send();
      },
    );

    api.put<{ Params: { id: string; githubId: number }; Body: { role: Role } }>(
      "/api/workspaces/:id/people/:githubId",
      { schema: { params: personParams, body: body({ role }) } },
      async (request, reply) => {
        const { id, githubId } = request.params;
        const { role } = request.body;
        await db.changeRole(pool, request.me!.id, id, githubId, role);
        return reply.code(204).send();
      },
    );

    api.delete<{ Params: { id: string; githubId: number } }>(
      "/api/workspaces/:id/people/:githubId",
      { schema: { params: personParams } },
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
            instructions: { type: "string", maxLength: MAX_INSTRUCTIONS },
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

    api.post<{ Params: { id: string }; Body: AgentSettings }>(
      "/api/workspaces/:id/agents",
      { schema: { params, body: agentSettings } },
      async (request) => {
        const { me, params, body } = request;
        return { id: await db.createAgent(pool, me!.id, params.id, body) };
      },
    );

    api.put<{ Params: { id: string }; Body: AgentSettings }>(
      "/api/agents/:id",
      { schema: { params, body: agentSettings } },
      async (request, reply) => {
        const { me, params, body } = request;
        await db.changeAgent(pool, me!.id, params.id, body);
        return reply.code(204).send();
      },
    );

    api.delete<{ Params: { id: string } }>(
      "/api/agents/:id",
      { schema: { params } },
      async (request, reply) => {
        await db.removeAgent(pool, request.me!.id, request.params.id);
        return reply.code(204).send();
      },
    );

    api.get<{ Params: { id: string } }>(
      "/api/workspaces/:id/models",
      { schema: { params } },
      (request) => db.listModels(pool, request.me!.id, request.params.id),
    );

    /** Settings that can be saved. Throws SettingsProblem for others. */
    const tidyModel = ({ key: _, ...settings }: ModelBody): ModelSettings => {
      const url = tidyAddress(settings.url);
      if (!url)
        throw new db.SettingsProblem(
          "This is not an address of an API. It looks like https://example.com/v1.",
        );
      if (new URL(url).hostname === new URL(publicUrl).hostname)
        throw new db.SettingsProblem("This is Buildmoot’s own address.");
      return { ...settings, url, host: settings.host || null };
    };
    const tryModel = async (settings: ModelSettings, key: string) => {
      const problem = await checkModel(settings, key, network);
      if (problem) throw new db.SettingsProblem(problem);
    };
    const storedKeysOnly = () =>
      new db.SettingsProblem("This server is not set up to store keys yet");

    api.post<{ Params: { id: string }; Body: ModelBody & { key: string } }>(
      "/api/workspaces/:id/models",
      { schema: { params, body: body({ ...modelSettings, key: apiKey }) } },
      async (request) => {
        const { me, params, body } = request;
        await db.requireRole(pool, me!.id, params.id, "admin"); // before anything is sent anywhere
        if (!vault) throw storedKeysOnly();
        const settings = tidyModel(body);
        await tryModel(settings, body.key);
        const { key } = body;
        const about = [me!.id, params.id, settings, key] as const;
        return { id: await db.createModel(pool, vault, ...about) };
      },
    );

    api.put<{ Params: { id: string }; Body: ModelBody }>(
      "/api/models/:id",
      {
        schema: {
          params,
          body: body({ ...modelSettings, key: maybe(apiKey) }),
        },
      },
      async (request, reply) => {
        const { me, params, body } = request;
        await db.findModel(pool, me!.id, params.id); // before anything is sent anywhere
        if (!vault) throw storedKeysOnly();
        const settings = tidyModel(body);
        if (body.key) await tryModel(settings, body.key);
        const about = [me!.id, params.id, settings, body.key] as const;
        await db.changeModel(pool, vault, ...about);
        return reply.code(204).send();
      },
    );

    api.delete<{ Params: { id: string } }>(
      "/api/models/:id",
      { schema: { params } },
      async (request, reply) => {
        await db.removeModel(pool, request.me!.id, request.params.id);
        return reply.code(204).send();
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
            limit: runLimit,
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
        await db.requireRole(pool, me!.id, params.id, "admin"); // before anything is sent to the provider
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
      Body: {
        key: string;
        /** Null for work on the session's files only. */
        projectId: string | null;
        task: string;
        agentId?: string;
        files?: FileRef[];
      };
    }>(
      "/api/sessions/:id/runs",
      {
        schema: {
          params,
          body: loose(
            {
              ...{ key, projectId: maybe(id), task: text, agentId: id },
              files: fileRefs,
            },
            ...["agentId", "files"],
          ),
        },
      },
      (request) => {
        const { key, projectId, task, agentId, files } = request.body;
        const command = {
          sessionId: request.params.id,
          key,
          actor: actor(request),
        };
        return said(
          command.sessionId,
          db.startRun(pool, command, projectId, task, agentId, files),
        );
      },
    );

    api.post<{
      Params: { id: string };
      Body: {
        key: string;
        projectId: string | null;
        agentId: string;
        text: string;
      };
    }>(
      "/api/sessions/:id/plan",
      {
        schema: {
          params,
          body: body({
            ...{ key, projectId: maybe(id), agentId: id },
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
      Body: { key: string; tasks: SeenTask[]; projectId: string | null };
    }>(
      "/api/sessions/:id/plan/start",
      {
        schema: {
          params,
          body: body({ key, tasks: seenTasks, projectId: maybe(id) }),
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
      Body: { key: string; version: number; projectId: string | null };
    }>(
      "/api/sessions/:id/tasks/:taskId/start",
      {
        schema: {
          params: taskParams,
          body: body({ key, version, projectId: maybe(id) }),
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

    api.post<{
      Params: { id: string; runId: string };
      Body: { key: string; to: string };
    }>(
      "/api/sessions/:id/runs/:runId/hand-over",
      { schema: { params: runParams, body: body({ key, to: id }) } },
      (request) => {
        const { key, to } = request.body;
        const command = commandOf(request, key);
        return db.handOverRun(pool, command, request.params.runId, to);
      },
    );

    addFiles(api);

    for (const [action, act] of [
      ["stop", db.stopRun],
      ["lock", db.lockRun],
      ["unlock", db.unlockRun],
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

  function addFiles(api: FastifyInstance) {
    type OneFile = { id: string; fileId: string };
    const path = "/api/sessions/:id/files";
    const upload = { bodyLimit: MAX_FILE };
    // Nothing arrives here for an empty file.
    const contentOf = (request: FastifyRequest) =>
      (request.body as Buffer | null | undefined) ?? Buffer.alloc(0);

    api.post<{
      Params: { id: string };
      Querystring: { key: string; name: string; attached?: boolean };
    }>(
      path,
      {
        ...upload,
        schema: {
          params,
          querystring: loose(
            {
              ...{
                key,
                name: { type: "string", minLength: 1, maxLength: 200 },
              },
              attached: { type: "boolean" },
            },
            "attached",
          ),
        },
      },
      (request) => {
        const { key, name, attached } = request.query;
        const command = commandOf(request, key);
        return db.addFile(pool, command, name, contentOf(request), attached);
      },
    );
    api.post<{ Params: OneFile; Querystring: { key: string } }>(
      `${path}/:fileId/versions`,
      { ...upload, schema: { params: fileParams, querystring: body({ key }) } },
      (request) => {
        const command = commandOf(request, request.query.key);
        const { fileId } = request.params;
        return db.replaceFile(pool, command, fileId, contentOf(request));
      },
    );

    api.get<{
      Params: OneFile;
      Querystring: { version?: number; show?: boolean };
    }>(
      `${path}/:fileId/content`,
      {
        schema: {
          params: fileParams,
          querystring: loose(
            { version, show: { type: "boolean" } },
            ...["version", "show"],
          ),
        },
      },
      async (request, reply) => {
        const { id, fileId } = request.params;
        const { version, show } = request.query;
        const { name, content } = await db.readFile(
          ...([pool, request.me!.id, id, fileId, version] as const),
        );
        const type = show ? typeOf(name) : null;
        const last = name.split("/").at(-1)!;
        const attachment = `attachment; filename*=UTF-8''${encodeURIComponent(last).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
        // Whoever wrote this file must not be able to act for the person who looks at it, or to send
        // anything anywhere. Browsers do not show a PDF with "sandbox", and keep its scripts apart.
        const isPdf = lookOf(name, false) === "pdf";
        return reply
          .type(type ?? "application/octet-stream")
          .headers({
            "content-disposition": type ? "inline" : attachment,
            "cache-control": version ? "private, max-age=3600" : "no-store",
            "content-security-policy": `default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'self'${isPdf ? "" : "; sandbox"}`,
          })
          .send(content);
      },
    );

    api.get<{ Params: OneFile; Querystring: { after: number } }>(
      `${path}/:fileId/live`,
      { websocket: true, schema: { params: fileParams, querystring } },
      (socket, request) =>
        live.followFile({
          ...{ socket, after: request.query.after },
          sessionId: request.params.id,
          fileId: request.params.fileId,
          whoIs: () => whoIs(request),
        }),
    );
    // An update repeats nothing, so it needs no key: sending it twice changes nothing.
    api.post<{ Params: OneFile }>(
      `${path}/:fileId/updates`,
      // It has everything that the person typed since the last one, and removed text takes some room too.
      { bodyLimit: 4 * MAX_TEXT, schema: { params: fileParams } },
      async (request, reply) => {
        const { id, fileId } = request.params;
        const update = contentOf(request);
        await db.typeInFile(pool, request.me!.id, id, fileId, update);
        return reply.code(204).send();
      },
    );

    for (const [action, act] of [
      ["keep", db.keepFile],
      ["remove", db.removeFile],
    ] as const)
      api.post<{ Params: OneFile; Body: { key: string } }>(
        `${path}/:fileId/${action}`,
        { schema: { params: fileParams, body: body({ key }) } },
        (request) => {
          const command = commandOf(request, request.body.key);
          return act(pool, command, request.params.fileId);
        },
      );
    api.post<{ Params: OneFile; Body: { key: string; version: number } }>(
      `${path}/:fileId/restore`,
      { schema: { params: fileParams, body: body({ key, version }) } },
      (request) => {
        const { key, version } = request.body;
        const command = commandOf(request, key);
        return db.restoreFile(pool, command, request.params.fileId, version);
      },
    );
    api.post<{
      Params: OneFile;
      Body: { key: string; version: number; quote: string; text: string };
    }>(
      `${path}/:fileId/comments`,
      {
        schema: {
          params: fileParams,
          body: body({
            ...{ key, version, text },
            quote: { type: "string", maxLength: 2000 },
          }),
        },
      },
      (request) => {
        const { key, version, quote, text } = request.body;
        const file = { fileId: request.params.fileId, version };
        const command = commandOf(request, key);
        return db.commentOnFile(pool, command, file, quote, text);
      },
    );
    api.post<{
      Params: { id: string; commentId: string };
      Body: { key: string };
    }>(
      "/api/sessions/:id/file-comments/:commentId/resolve",
      {
        schema: {
          params: { type: "object", properties: { id, commentId: id } },
          body: body({ key }),
        },
      },
      (request) => {
        const command = commandOf(request, request.body.key);
        return db.resolveComment(pool, command, request.params.commentId);
      },
    );
  }
}
