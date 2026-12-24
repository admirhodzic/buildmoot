import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { Changes, CheckoutJob } from "@buildmoot/db";
import { reportError, type Checkout } from "@buildmoot/shared";
import {
  RepositoryUnavailable,
  withRepositoryBundle,
  type GitHubApp,
} from "./github.ts";
import type { Sandbox, SandboxOptions } from "./sandbox.ts";

export const REPOSITORY = "/work/repository";
const MAX_OUTPUT = 64 * 1024;

export interface CheckoutContext {
  app: GitHubApp | null;
  allow: string[];
  minutes: number;
  /** Ends when the runner is asked to stop. */
  stop: AbortSignal;
  createSandbox: (options: SandboxOptions) => Promise<Sandbox>;
}

/** Copies the project into a new sandbox. No GitHub credential goes in with it. Returns the commit. */
export async function openRepository(
  sandbox: Sandbox,
  app: GitHubApp,
  job: CheckoutJob,
  signal: AbortSignal,
): Promise<string> {
  return withRepositoryBundle(app, job, signal, async (file, branch) => {
    let output = "";
    const code = await sandbox.exec(
      `set -e
       cat > /tmp/bundle
       git clone --quiet --branch="$1" /tmp/bundle "$2" >&2
       rm /tmp/bundle
       cd "$2"
       git remote remove origin
       git rev-parse HEAD`,
      {
        args: [branch, REPOSITORY],
        input: createReadStream(file),
        onOutput: (t) => (output += t),
      },
    );
    const commit = output.trim().split("\n").at(-1) ?? "";
    if (code !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
      throw new Error(
        `The sandbox could not open the repository: ${output.slice(-1000)}`,
      );
    }
    return commit;
  });
}

/** The starting commit is gone, for example because the branch was rewritten on GitHub. */
export class StartNotFound extends Error {}

/** Puts back the code as an earlier run left it: its starting commit, with its changes not committed. */
export async function restoreWork(
  sandbox: Sandbox,
  { commit, patch }: { commit: string; patch: Buffer },
): Promise<void> {
  const options = { args: [commit], cwd: REPOSITORY };
  if (await sandbox.exec('git cat-file -e "$1^{commit}"', options))
    throw new StartNotFound();
  let output = "";
  const code = await sandbox.exec(
    `set -e
     cat > /tmp/earlier.patch
     git reset --quiet --hard "$1"
     if [ -s /tmp/earlier.patch ]; then git apply --index --whitespace=nowarn /tmp/earlier.patch; fi
     rm /tmp/earlier.patch`,
    {
      ...options,
      input: Readable.from([patch], { objectMode: false }),
      onOutput: (t) => (output += t),
    },
  );
  if (code !== 0)
    throw new Error(`The earlier changes do not apply: ${output.slice(-1000)}`);
}

/** What a setup command left behind is not the agent's work, so Git should not see it as new. */
export async function ignoreLeftovers(sandbox: Sandbox): Promise<void> {
  await sandbox.exec(
    String.raw`git -c core.quotePath=false ls-files --others --exclude-standard --directory |
      sed 's/[][\*?!# ]/\\&/g; s|^|/|' >> .git/info/exclude`,
    { cwd: REPOSITORY },
  );
}

export class ChangesTooLarge extends Error {}
const MAX_PATCH = 5 * 1024 * 1024;

/**
 * Everything that differs from the starting commit, except files that Git ignores. While the agent
 * works, `isWorking` keeps this apart from its own use of Git: nothing in `.git` changes.
 */
export async function collectChanges(
  sandbox: Sandbox,
  commit: string,
  { isWorking = false } = {},
): Promise<Changes> {
  let output = "";
  // The agent had full control in there, so the size is checked here as well.
  const longest = 100 + Math.ceil(MAX_PATCH / 3) * 4;
  // The first line counts, and the second is the patch. It is encoded because files can hold any bytes.
  const code = await sandbox.exec(
    `set -e
     exec 2>/dev/null
     own=$(mktemp -d)
     trap 'rm -rf "$own"' EXIT
     if [ "$3" = working ]; then
       cp .git/index "$own/index"
       mkdir "$own/objects"
       export GIT_INDEX_FILE="$own/index" GIT_OBJECT_DIRECTORY="$own/objects"
       export GIT_ALTERNATE_OBJECT_DIRECTORIES="$PWD/.git/objects"
     else
       rm -f .git/index.lock
     fi
     git add --all
     # Git's defaults, whatever the settings in the repository say.
     changes() {
       git -c core.quotePath=true -c diff.renameLimit=1000 -c diff.suppressBlankEmpty=false \
         diff --cached --no-color --no-ext-diff --no-textconv --find-renames --diff-algorithm=default \
         --submodule=short --ignore-submodules=none -O/dev/null "$@"
     }
     changes --numstat "$1" > "$own/count"
     awk '{ added += $1; removed += $2 } END { print NR + 0, added + 0, removed + 0 }' "$own/count"
     # Only here, because --unified also prints the lines.
     changes --binary --unified=3 --inter-hunk-context=0 --src-prefix=a/ --dst-prefix=b/ "$1" > "$own/patch"
     if [ "$(wc -c < "$own/patch")" -gt "$2" ]; then exit 90; fi
     base64 --wrap=0 "$own/patch"`,
    {
      args: [commit, String(MAX_PATCH), isWorking ? "working" : "ended"],
      cwd: REPOSITORY,
      onOutput: (t) => (output = (output + t).slice(0, longest + 1)),
    },
  );
  if (code === 90 || output.length > longest) throw new ChangesTooLarge();
  const [counts = "", encoded = ""] = output.split("\n");
  const [files, added, removed] = counts.split(" ").map(Number);
  if (code !== 0 || !/^\d+ \d+ \d+$/.test(counts))
    throw new Error(`The changes could not be collected: exit code ${code}`);
  return {
    files: files!,
    added: added!,
    removed: removed!,
    patch: Buffer.from(encoded, "base64"),
  };
}

/** Opens a project in a sandbox, runs its setup command and removes the sandbox. Never throws. */
export async function runCheckout(
  job: CheckoutJob,
  context: CheckoutContext,
): Promise<Checkout> {
  const { app, allow, minutes, stop, createSandbox } = context;
  const timeUp = AbortSignal.timeout(minutes * 60_000);
  const signal = AbortSignal.any([stop, timeUp]);
  let commit: string | null = null;
  let output = "";
  const failed = (problem: string): Checkout => ({
    status: "failed",
    commit,
    output,
    problem,
  });
  if (!app)
    return failed(
      "This server has no GitHub App key, so it cannot open repositories.",
    );

  let sandbox: Sandbox | undefined;
  try {
    sandbox = await createSandbox({ allow, signal });
    commit = await openRepository(sandbox, app, job, signal);
    if (job.setupCommand.trim()) {
      const code = await sandbox.exec(job.setupCommand, {
        cwd: REPOSITORY,
        onOutput: (text) => (output = (output + text).slice(-MAX_OUTPUT)),
      });
      if (code !== 0)
        return failed(`The setup command failed with exit code ${code}.`);
    }
    return { status: "ready", commit, output, problem: null };
  } catch (error) {
    if (stop.aborted) return failed("The runner stopped. Try again.");
    if (timeUp.aborted)
      return failed(
        `This took longer than ${minutes} minutes and was stopped.`,
      );
    if (error instanceof RepositoryUnavailable) {
      return failed(
        "Buildmoot can no longer read this repository. Check its access on GitHub.",
      );
    }
    reportError("runner", error, { checkout: job.id });
    return failed("Something went wrong while opening the repository.");
  } finally {
    await sandbox?.remove();
  }
}
