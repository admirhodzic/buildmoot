import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  findSignedIn,
  saveChoices,
  signIn,
  SIGN_IN_DAYS,
  signOut,
  type GitHubAccount,
  type Pool,
  type Repository,
} from "@buildmoot/db";
import type { Me, reportError } from "@buildmoot/shared";
import type { Config } from "./config.ts";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const random = () => randomBytes(32).toString("base64url");

export function addSignIn(
  app: FastifyInstance,
  pool: Pool,
  { publicUrl, github }: Config,
  report: typeof reportError,
): (request: FastifyRequest) => Promise<Me | null> {
  const secure = publicUrl.startsWith("https:");
  // Browsers accept a __Host- cookie only over HTTPS, and never from another subdomain.
  const [SIGNED_IN, ATTEMPT] = ["buildmoot", "buildmoot_attempt"].map((n) =>
    secure ? `__Host-${n}` : n,
  ) as [string, string];
  const cookie = {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure,
  } as const;
  const callback = `${publicUrl}/auth/github/callback`;

  const whoIs = async (request: FastifyRequest) => {
    const token = request.cookies[SIGNED_IN];
    return token ? findSignedIn(pool, token) : null;
  };

  // Both go to GitHub, which confirms who the person is. The second also asks what they can write to.
  // GitHub sends people to the second address after they choose repositories. It adds an installation
  // number, which is ignored because anyone could make one up.
  for (const [path, purpose] of [
    ["/auth/github", "sign-in"],
    ["/auth/github/repositories", "repositories"],
  ] as const) {
    app.get<{ Querystring: { session?: unknown } }>(
      path,
      async (request, reply) => {
        if (!github.clientId || !github.clientSecret)
          return reply.redirect("/?signin=not-set-up");
        const [state, verifier] = [random(), random()];
        // Someone who opened a session's address gets back to it. Only an id is taken, never an address.
        const { session } = request.query;
        const back =
          typeof session === "string" && UUID.test(session) ? session : "";
        reply.setCookie(ATTEMPT, `${state}.${verifier}.${purpose}.${back}`, {
          ...cookie,
          maxAge: 600,
        });
        const query = new URLSearchParams({
          client_id: github.clientId,
          redirect_uri: callback,
          state,
          code_challenge: createHash("sha256")
            .update(verifier)
            .digest("base64url"),
          code_challenge_method: "S256",
          allow_signup: "false",
        });
        return reply.redirect(`${github.url}/login/oauth/authorize?${query}`);
      },
    );
  }

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/auth/github/callback",
    async (request, reply) => {
      const { code, state, error } = request.query;
      const [expected, verifier, purpose, session] = (
        request.cookies[ATTEMPT] ?? ""
      ).split(".");
      reply.clearCookie(ATTEMPT, cookie);
      // Only the browser that started this attempt may finish it.
      if (!expected || !verifier || state !== expected)
        return reply.redirect("/?signin=expired");
      if (error || typeof code !== "string")
        return reply.redirect("/?signin=cancelled");
      try {
        // GitHub's token is used here to ask what is needed, and then dropped.
        const github = await openGitHub(code, verifier);
        const account = await github.account();
        if (purpose === "repositories") {
          const me = await whoIs(request);
          if (!me) return reply.redirect("/?signin=expired");
          if (me.githubId !== account.id)
            return reply.redirect("/?signin=other-account");
          await saveChoices(pool, me.id, await github.repositories());
          return reply.redirect("/?repositories=ready");
        }
        const token = await signIn(pool, account);
        if (!token) return reply.redirect("/?signin=not-invited");
        reply.setCookie(SIGNED_IN, token, {
          ...cookie,
          maxAge: SIGN_IN_DAYS * 24 * 60 * 60,
        });
        return reply.redirect(session ? `/sessions/${session}` : "/");
      } catch (cause) {
        report("server", cause, { route: "/auth/github/callback" });
        return reply.redirect("/?signin=failed");
      }
    },
  );

  app.post("/auth/sign-out", async (request, reply) => {
    const token = request.cookies[SIGNED_IN];
    if (token) await signOut(pool, token);
    return reply.clearCookie(SIGNED_IN, cookie).code(204).send();
  });

  /** Lets the server ask GitHub questions as the person who just came back from there. */
  async function openGitHub(code: string, verifier: string) {
    const exchange = await fetch(`${github.url}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({
        client_id: github.clientId,
        client_secret: github.clientSecret,
        code,
        redirect_uri: callback,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const { access_token, error } = (await exchange.json()) as Record<
      string,
      string
    >;
    if (!access_token)
      throw new Error(
        `GitHub refused the sign-in: ${error ?? exchange.status}`,
      );

    const get = async (path: string) => {
      const r = await fetch(github.apiUrl + path, {
        headers: {
          authorization: `Bearer ${access_token}`,
          "user-agent": "buildmoot",
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok)
        throw new Error(
          `GitHub answered ${r.status} for ${path.split("?")[0]}`,
        );
      return r.json();
    };
    /** Reads up to 1,000 entries of a list that GitHub serves in pages. */
    const getAll = async (path: string, name: string) => {
      const all: any[] = [];
      for (let page = 1; page <= 10; page++) {
        const list = ((await get(`${path}?per_page=100&page=${page}`)) as any)[
          name
        ] as any[];
        all.push(...list);
        if (list.length < 100) break;
      }
      return all;
    };

    return {
      async account(): Promise<GitHubAccount> {
        const { id, login } = (await get("/user")) as Partial<GitHubAccount>;
        if (!Number.isSafeInteger(id) || !login)
          throw new Error("GitHub did not say who this is");
        return { id: id!, login };
      },
      /** Repositories that the app can reach and that this person can write to. */
      async repositories(): Promise<Repository[]> {
        const found: Repository[] = [];
        for (const { id } of await getAll(
          "/user/installations",
          "installations",
        )) {
          const list = await getAll(
            `/user/installations/${Number(id)}/repositories`,
            "repositories",
          );
          for (const r of list) {
            if (!r.permissions?.push || r.archived) continue;
            const {
              id: githubId,
              full_name: fullName,
              default_branch: defaultBranch,
            } = r;
            found.push({
              githubId,
              installationId: id,
              fullName,
              defaultBranch,
            });
          }
        }
        return found;
      },
    };
  }

  return whoIs;
}
