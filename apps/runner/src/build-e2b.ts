// Builds the sandbox at E2B. Run it with `npm run sandbox:build:e2b` when something in `sandbox/` changed.
import { readFileSync } from "node:fs";
import { Template } from "e2b";
import { FOLDER, SIZE, templateName } from "./e2b.ts";

if (!process.env.E2B_API_KEY) throw new Error("Set E2B_API_KEY in .env");
const name = templateName();
if (await Template.exists(name)) console.log(`${name} is there already.`);
else {
  // E2B has no use for a command that only waits.
  const dockerfile = readFileSync(`${FOLDER}Dockerfile`, "utf8");
  const template = Template({ fileContextPath: FOLDER }).fromDockerfile(
    dockerfile.replace(/^CMD .*$/m, ""),
  );
  await Template.build(template, name, {
    ...SIZE,
    onBuildLogs: ({ message }) => console.log(message),
  });
  console.log(`Built ${name}.`);
}
