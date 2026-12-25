import path from "node:path";
import type {
  PublicationJob,
  PublicationResult,
  PublishedStep,
} from "@buildmoot/db";
import { reportError } from "@buildmoot/shared";
import {
  PermissionMissing,
  RepositoryUnavailable,
  withRepository,
  type GitHubApp,
  type OpenRepository,
} from "./github.ts";

/** Why there is no pull request, in words for the people in the session. */
class Problem extends Error {}

/** Marks the commits that Buildmoot made. Addresses that end in .invalid belong to nobody. */
const EMAIL = "noreply@buildmoot.invalid";

interface PullRequest {
  number: number;
  html_url: string;
  body: string | null;
  state: "open" | "closed";
  head: { ref: string };
}

/** Gets the session's code after one of its steps, as a patch since the commit that it started from. */
type ReadPatch = (step: string) => Promise<Buffer>;

/** Ends the message of each commit, and says which work is in it. */
const TRAILER = "Buildmoot-Step";
/** What is between these in a pull request's description is Buildmoot's. The rest belongs to people. */
const [BEGIN, END] = ["<!-- buildmoot:begin -->", "<!-- buildmoot:end -->"];
/** GitHub takes 65,536 characters. */
const MAX_LIST = 50_000;

/**
 * Puts the approved changes on GitHub with one commit for each task, and opens a pull request or adds to the one the
 * session has open. This happens in the runner and never in a sandbox. The code is not checked out or
 * run here. Can be repeated after a crash: it finds what is already there. Never throws.
 */
export async function publish(
  job: PublicationJob,
  app: GitHubApp | null,
  stop: AbortSignal,
  readPatch: ReadPatch,
): Promise<PublicationResult> {
  if (!app)
    return {
      problem:
        "This server has no GitHub App key, so it cannot open pull requests.",
    };
  const timeUp = AbortSignal.timeout(5 * 60_000);
  const signal = AbortSignal.any([stop, timeUp]);
  try {
    return await withRepository(
      app,
      job,
      { contents: "write", pull_requests: "write" },
      signal,
      (repository) => put(job, repository, app.url, readPatch),
    );
  } catch (error) {
    if (stop.aborted)
      return { problem: "The runner stopped. You can try again." };
    if (timeUp.aborted)
      return { problem: "GitHub took too long. You can try again." };
    if (error instanceof Problem) return { problem: error.message };
    if (error instanceof PermissionMissing)
      return {
        problem:
          "Buildmoot may not write to this repository yet. On GitHub, its app needs read and write access to Contents and Pull requests, and the repository's owner has to accept that. Then try again.",
      };
    if (error instanceof RepositoryUnavailable)
      return {
        problem:
          "Buildmoot can no longer reach this repository. Check its access on GitHub.",
      };
    reportError("runner", error, { publication: job.id });
    return {
      problem: "Something went wrong with GitHub. You can try again.",
    };
  }
}

async function put(
  job: PublicationJob,
  repository: OpenRepository,
  gitHubUrl: string,
  readPatch: ReadPatch,
): Promise<PublicationResult> {
  const { git, call, folder, fullName, branch: base } = repository;
  const { commit: start, steps, title } = job;
  const { branch, open } = await findBranch(job, repository);
  const isThere = (commit: string) =>
    git(["cat-file", "-e", `${commit}^{commit}`]).then(
      () => true,
      () => false,
    );
  if (!(await isThere(start)))
    await git(["fetch", "--quiet", "origin", start]).catch(() => {
      throw new Problem(
        "The commit that this session started from is no longer on GitHub.",
      );
    });

  const env = { GIT_INDEX_FILE: path.join(folder, "index") };
  const trees = new Map<string, string>();
  /** The session's files after a step, exactly as they were approved. */
  const treeOf = async ({ id }: PublishedStep) => {
    let tree = trees.get(id);
    if (tree) return tree;
    const input = await readPatch(id);
    await git(["read-tree", start], { env });
    if (input.length)
      await git(["apply", "--cached", "--whitespace=nowarn"], { env, input });
    tree = (await git(["write-tree"], { env })).trim();
    trees.set(id, tree);
    return tree;
  };

  const ref = `refs/heads/${branch}`;
  const head = (await git(["ls-remote", "origin", ref])).split("\t")[0]!;
  /** How many of the steps the branch has already. */
  let there = 0;
  if (head) {
    await git(["fetch", "--quiet", "origin", head]);
    const range = [`${start}..${head}`];
    const emails = await git(["log", "--format=%ce", ...range]);
    // The next commits replace what is on the branch, so anything that others added would be lost.
    if (emails.split("\n").every((e) => e === "" || e === EMAIL))
      there = await countSteps(steps, head, git, treeOf);
    if (!there)
      throw new Problem(
        `Someone else has changed the branch ${branch} on GitHub, so Buildmoot did not touch it. Merge or close its pull request, then try again to open a new one.`,
      );
  }
  /** The folder that Buildmoot may not change, as it is in a commit or tree. */
  const workflowsOf = (tree: string) =>
    git(["ls-tree", tree, "--", ".github/workflows"]);
  const allowed = await workflowsOf(start);
  let tip = head;
  let together: PublishedStep[] = [];
  for (const step of steps.slice(there)) {
    together.push(step);
    const tree = await treeOf(step);
    // GitHub looks at every commit. One task's change to a workflow that a later task takes back would
    // block the branch for good, so these tasks share a commit.
    if (step !== steps.at(-1) && (await workflowsOf(tree)) !== allowed)
      continue;
    const name = "Buildmoot";
    const date = new Date(step.joinedAt).toISOString();
    const parent = tip || start;
    const commit = await git(["commit-tree", tree, "-p", parent], {
      input: messageOf(together, job.sessionUrl),
      env: {
        ...{ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: EMAIL },
        ...{ GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: EMAIL },
        ...{ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      },
    });
    tip = commit.trim();
    together = [];
  }
  if (tip !== head)
    // Without force, so GitHub refuses it if someone changed the branch at this moment.
    await git(["push", "--quiet", "origin", `${tip}:${ref}`]).catch(
      (error: Error) => {
        throw explainPush(error);
      },
    );

  const result = ({ html_url: url, number }: PullRequest, isNew: boolean) => {
    if (!url.startsWith(`${gitHubUrl}/`))
      throw new Error("GitHub gave an unexpected address");
    return { url, number, isNew };
  };
  const text = describe(job);
  if (open) {
    const body = withText(open.body ?? "", text);
    if (body !== open.body) {
      const route = `/repos/${fullName}/pulls/${open.number}`;
      const changed = await call("PATCH", route, { body });
      if (changed.status === 403) throw new PermissionMissing();
      if (!changed.ok)
        throw new Error(
          `GitHub did not change the pull request: ${changed.status}`,
        );
    }
    return result(open, false);
  }
  const body = text;
  const made = await call("POST", `/repos/${fullName}/pulls`, {
    ...{ title, body, head: branch, base },
  });
  if (made.status === 403) throw new PermissionMissing();
  if (!made.ok)
    throw new Error(
      `GitHub did not open the pull request: ${made.status} ${(await made.text()).slice(0, 500)}`,
    );
  return result((await made.json()) as PullRequest, true);
}

/** How many steps are on a branch that only Buildmoot has written to. 0 if its files are not from any of them. */
async function countSteps(
  steps: PublishedStep[],
  head: string,
  git: OpenRepository["git"],
  treeOf: (step: PublishedStep) => Promise<string>,
): Promise<number> {
  const tree = (await git(["rev-parse", `${head}^{tree}`])).trim();
  const format = `--format=%(trailers:key=${TRAILER},valueonly)`;
  const named = (await git(["log", "-1", format, head])).trim();
  // Earlier versions of Buildmoot sent all steps as one commit, without naming them.
  for (const [i, step] of [...steps.entries()].reverse())
    if ((!named || named === step.id) && (await treeOf(step)) === tree)
      return i + 1;
  return 0;
}

const names = (list: string[]) =>
  new Intl.ListFormat("en").format(list.map(quiet));

/** One line, in which "@name" does not tell a stranger on GitHub that they were mentioned. */
const quiet = (text: string) =>
  text.replaceAll(/\s+/g, " ").trim().replaceAll("@", "@\u200b");

const markdown = (text: string) =>
  quiet(text).replaceAll(/[\\`*_[\]<>|~&]/g, "\\$&");

const linkTo = ({ taskId }: PublishedStep, sessionUrl: string) =>
  taskId ? `${sessionUrl}#tasks/${taskId}` : sessionUrl;

const byWhom = ({ agents, approvedBy }: PublishedStep) =>
  `Done by ${names(agents)}${approvedBy ? `, approved by ${quiet(approvedBy)}` : ""}`;

/** The message of a commit. It has one step, except when several had to share it. */
function messageOf(steps: PublishedStep[], sessionUrl: string): string {
  const [first, ...others] = steps;
  const about = (step: PublishedStep) =>
    `${byWhom(step)} in Buildmoot.\nTask: ${linkTo(step, sessionUrl)}\n`;
  return [
    `${quiet(first!.title)}\n`,
    about(first!),
    ...others.map((step) => `Also: ${quiet(step.title)}\n${about(step)}`),
    `${TRAILER}: ${steps.at(-1)!.id}\n`,
  ].join("\n");
}

/** What a pull request says about the code in it. */
function describe(job: PublicationJob): string {
  const { steps, sessionUrl, requestedBy, participants } = job;
  const agents = [...new Set(steps.flatMap((s) => s.agents))].sort();
  let list = "";
  for (const [i, step] of steps.entries()) {
    const line = `${i + 1}. [${markdown(step.title)}](${linkTo(step, sessionUrl)})<br>${byWhom(step)}\n`;
    if (list.length + line.length > MAX_LIST) {
      list += `\nThe other ${steps.length - i} are in the session.\n`;
      break;
    }
    list += line;
  }
  return `${BEGIN}
${names(agents)} made these changes in a [Buildmoot session](${sessionUrl}). ${steps.length === 1 ? "It has one task" : `These ${steps.length} tasks are in it`}:

${list}
- **Sent to GitHub by:** ${requestedBy}
- **Participants:** ${[...participants, ...agents.map(quiet)].join(", ")}
${END}
`;
}

/** Replaces Buildmoot's part of a description and keeps everything that people wrote around it. */
function withText(body: string, text: string): string {
  const begin = body.indexOf(BEGIN);
  const end = body.indexOf(END, begin);
  if (begin < 0 || end < 0) return body.trim() ? `${body}\n\n${text}` : text;
  return body.slice(0, begin) + text.trimEnd() + body.slice(end + END.length);
}

/** A session has one branch. Once its pull request is merged or closed, the next one gets a new branch. */
async function findBranch(
  { sessionId }: PublicationJob,
  { call, fullName }: OpenRepository,
): Promise<{ branch: string; open: PullRequest | undefined }> {
  const name = `buildmoot/${sessionId.replaceAll("-", "").slice(0, 12)}`;
  const owner = fullName.split("/")[0]!;
  for (let n = 1; n <= 50; n++) {
    const branch = n === 1 ? name : `${name}-${n}`;
    const query = new URLSearchParams({
      ...{ state: "all", head: `${owner}:${branch}`, per_page: "100" },
    });
    const found = await call("GET", `/repos/${fullName}/pulls?${query}`);
    if (found.status === 403) throw new PermissionMissing();
    if (!found.ok)
      throw new Error(`GitHub did not list pull requests: ${found.status}`);
    const all = ((await found.json()) as PullRequest[]).filter(
      (p) => p.head.ref === branch,
    );
    const open = all.find((p) => p.state === "open");
    if (open || !all.length) return { branch, open };
  }
  throw new Problem("This session has too many pull requests already.");
}

function explainPush(error: Error): Error {
  const text = error.message;
  if (/workflow/i.test(text))
    return new Problem(
      "The changes touch a GitHub Actions workflow in .github/workflows. Buildmoot may not change those, because they can run with the repository's secrets. Ask an agent to leave them out, or apply the patch yourself.",
    );
  if (/\b403\b|Permission to .* denied|Write access/i.test(text))
    return new PermissionMissing();
  if (/\[rejected\]|\[remote rejected\]/.test(text))
    return new Problem(
      "GitHub refused the branch, for example because of a rule in the repository or because someone changed the branch at the same moment. You can try again.",
    );
  return error;
}
