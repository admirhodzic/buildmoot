// npm run invite -- "Workspace name" github-login [--remove]
import { parseArgs } from "node:util";
import { createPool, invite, migrate, removePerson } from "@buildmoot/db";
import { loadConfig } from "./config.ts";
import { findAccount } from "./github.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { remove: { type: "boolean", default: false } },
});
const [workspace, login, ...rest] = positionals;
if (!workspace?.trim() || !login || rest.length) {
  console.error(
    'Usage: npm run invite -- "Workspace name" github-login [--remove]',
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
    const { role, created } = await invite(pool, workspace, account);
    if (created) console.log(`Created the workspace ${workspace}.`);
    console.log(`${account.login} can sign in to ${workspace} as ${role}.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
