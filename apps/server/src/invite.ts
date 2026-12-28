// npm run invite -- "Workspace name" github-login [--role viewer|editor|maintainer|admin] [--remove]
import { parseArgs } from "node:util";
import { createPool, invite, migrate, removePerson } from "@buildmoot/db";
import { ROLES } from "@buildmoot/shared";
import { loadConfig } from "./config.ts";
import { findAccount } from "./github.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    remove: { type: "boolean", default: false },
    role: { type: "string", default: "editor" },
  },
});
const [workspace, login, ...rest] = positionals;
const wanted = ROLES.find((r) => r === values.role);
if (!workspace?.trim() || !login || rest.length || !wanted) {
  console.error(
    'Usage: npm run invite -- "Workspace name" github-login [--role viewer|editor|maintainer|admin] [--remove]',
  );
  process.exit(1);
}

const pool = createPool();
try {
  const account = await findAccount(loadConfig().github.apiUrl, login);

  await migrate(pool);
  if (values.remove) {
    const removed = await removePerson(pool, workspace, account.id);
    console.log(
      `${account.login} ${removed ? "was removed from" : "was not in"} ${workspace}.`,
    );
  } else {
    const { role, created } = await invite(
      ...([pool, workspace, account, wanted] as const),
    );
    if (created) console.log(`Created the workspace ${workspace}.`);
    console.log(
      `${account.login} can sign in to ${workspace}, with the role ${role}.`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
