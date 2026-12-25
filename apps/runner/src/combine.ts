import { Readable } from "node:stream";
import type { SavedWork } from "@buildmoot/db";
import { REPOSITORY, StartNotFound } from "./checkout.ts";
import type { Sandbox } from "./sandbox.ts";

/** A session's code: the commit it started from, and a Git patch with everything since. */
export interface Code {
  commit: string;
  patch: Buffer;
}

export interface Opened {
  /** A commit in the sandbox with the session's code. What an agent does is compared with it. */
  base: string;
  /** The files as Git put them there, together with the earlier work. */
  tree: string;
  /** The files in which the earlier work does not fit. Git left both versions in them, between markers. */
  conflicts: string[];
  /** What Git says about these. */
  report: string;
}

/** The names that an agent can use for the two sides of a conflict, and for the code before both. */
export const SIDES = {
  start: "buildmoot/start",
  session: "buildmoot/session",
  task: "buildmoot/task",
};

/**
 * Makes `code` the last commit in the sandbox, and puts `work` on top of it, not committed. Git merges
 * the two as it merges branches, because a patch would be refused for harmless reasons.
 */
export async function openCode(
  sandbox: Sandbox,
  code: Code,
  work?: SavedWork,
): Promise<Opened> {
  const put = async (name: string, content: Buffer) => {
    const input = Readable.from([content], { objectMode: false });
    const script = 'mkdir -p /tmp/combine && cat > "/tmp/combine/$1"';
    if (await sandbox.exec(script, { args: [name], input }))
      throw new Error("The sandbox did not take the code");
  };
  await put("code", code.patch);
  await put("start", work?.base ?? Buffer.alloc(0));
  await put("work", work?.patch ?? Buffer.alloc(0));
  let output = "";
  const exit = await sandbox.exec(
    `files=/tmp/combine
     exec 2> "$files/errors"
     fail() { cat "$files/errors"; exit 81; }
     for commit in "$1" "$2"; do
       [ -z "$commit" ] || git cat-file -e "$commit^{commit}" || exit 80
     done
     export GIT_AUTHOR_NAME=Buildmoot GIT_AUTHOR_EMAIL=noreply@buildmoot.invalid
     export GIT_COMMITTER_NAME=Buildmoot GIT_COMMITTER_EMAIL=noreply@buildmoot.invalid
     # The files of a commit after some patches. Touches neither the working files nor the index.
     tree() {
       export GIT_INDEX_FILE="$files/index"
       git read-tree "$1" || return 1
       shift
       for patch; do
         [ ! -s "$patch" ] || git apply --cached --whitespace=nowarn "$patch" || return 1
       done
       git write-tree
     }
     code=$(tree "$1" "$files/code") || fail
     base=$1
     if [ -s "$files/code" ]; then
       base=$(git commit-tree "$code" -p "$1" -m "Earlier work in this session") || fail
     fi
     git reset --quiet --hard "$base" || fail
     echo "$base"
     if [ -z "$2" ]; then echo "$code"; rm -r "$files"; exit; fi
     before=$(tree "$2" "$files/start") && after=$(tree "$2" "$files/start" "$files/work") || fail
     start=$(git commit-tree "$before" -m "Before both") || fail
     git branch --force ${SIDES.start} "$start" || fail
     git branch --force ${SIDES.session} "$(git commit-tree "$code" -p "$start" -m "The session's code")" || fail
     git branch --force ${SIDES.task} "$(git commit-tree "$after" -p "$start" -m "This task's earlier work")" || fail
     git -c core.quotePath=false -c merge.renameLimit=1000 -c merge.conflictStyle=merge \\
       merge-tree --write-tree --name-only ${SIDES.session} ${SIDES.task} > "$files/result"
     [ $? -le 1 ] || fail
     git read-tree -u --reset "$(head -n 1 "$files/result")" || fail
     head -c 100000 "$files/result"
     rm -r "$files"`,
    {
      args: [code.commit, work?.commit ?? ""],
      cwd: REPOSITORY,
      onOutput: (t) => (output += t),
    },
  );
  if (exit === 80) throw new StartNotFound();
  const [base = "", tree = "", ...rest] = output.split("\n");
  if (exit !== 0 || !base || !tree)
    throw new Error(`The code could not be combined: ${output.slice(-1000)}`);
  const end = rest.indexOf("");
  const conflicts = [...new Set(end < 0 ? [] : rest.slice(0, end))];
  return {
    ...{ base, tree, conflicts },
    report: conflicts.length ? rest.slice(end + 1).join("\n") : "",
  };
}

/** The files that still have the markers of a conflict, where the session's code had none. */
export async function findMarkers(
  sandbox: Sandbox,
  base: string,
): Promise<string[]> {
  let output = "";
  const exit = await sandbox.exec(
    `markers='^(<{7}|>{7}) '
     git -c core.quotePath=false diff --cached --name-only --diff-filter=d -G"$markers" "$1" > /tmp/changed || exit 1
     while IFS= read -r file; do
       if git show ":$file" | grep -qE "$markers"; then printf '%s\\n' "$file"; fi
     done < /tmp/changed`,
    { args: [base], cwd: REPOSITORY, onOutput: (t) => (output += t) },
  );
  if (exit !== 0)
    throw new Error("The code could not be searched for conflicts");
  return output.split("\n").filter(Boolean);
}
