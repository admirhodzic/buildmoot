// Adds KEY_ENCRYPTION_KEY to .env, or to the file named as an argument. Never replaces one, because
// the workspaces' stored keys could then not be opened any more.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const file = process.argv[2] ?? ".env";
const NAME = "KEY_ENCRYPTION_KEY";
const text = existsSync(file) ? readFileSync(file, "utf8") : "";
const line = new RegExp(`^[ \\t]*${NAME}[ \\t]*=[ \\t]*(.*)$`, "m");
if (line.exec(text)?.[1].trim()) {
  console.log(`${file} already has ${NAME}. Nothing was changed.`);
} else {
  const entry = `${NAME}=${randomBytes(32).toString("base64")}`;
  const start = text && !text.endsWith("\n") ? `${text}\n` : text;
  writeFileSync(
    file,
    line.test(text) ? text.replace(line, () => entry) : `${start}${entry}\n`,
  );
  console.log(
    `Added ${NAME} to ${file}. Keep a copy somewhere safe, apart from database backups.`,
  );
}
