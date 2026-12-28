// What only Docker needs. Runs with `npm run test:sandbox`, unless SANDBOX_PROVIDER names another one.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import { createDockerSandbox, removeExpiredSandboxes } from "./docker.ts";

const allow = ["registry.npmjs.org"];
const signal = new AbortController().signal;
const skip = (process.env.SANDBOX_PROVIDER || "docker") !== "docker";

describe("docker", { skip, concurrency: 2 }, () => {
  test("an abandoned sandbox is removed, and one in use is not", async () => {
    const names: string[] = [];
    const list = () => {
      const all = execFileSync(
        "docker",
        ["ps", "--all", "--format", "{{.Names}}"],
        {
          encoding: "utf8",
        },
      ).split("\n");
      return names.map((n) => all.filter((x) => x.startsWith(n)).length);
    };
    const create = async (lifetimeMs?: number) => {
      const sandbox = await createDockerSandbox({ allow, signal, lifetimeMs });
      names.push(sandbox.name);
      return sandbox;
    };
    const inUse = await create();
    await create(-1); // the runner crashed and its time is up
    assert.deepEqual(list(), [2, 2]);
    await removeExpiredSandboxes();
    assert.deepEqual(list(), [2, 0]);
    await inUse.remove();
    assert.deepEqual(list(), [0, 0]);
  });

  test("when a runner is killed, its sandbox loses all access at once", async () => {
    const script = `
      const { createDockerSandbox } = await import(${JSON.stringify(new URL("docker.ts", import.meta.url).href)});
      const signal = new AbortController().signal;
      const model = { provider: "anthropic", key: "secret-key", url: "https://api.anthropic.com", limit: 1, onUsage() {} };
      const { name } = await createDockerSandbox({ allow: [], model, signal, lifetimeMs: -1 });
      console.log(name);
      setInterval(() => {}, 1000);`;
    const runner = spawn(process.execPath, [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      script,
    ]);
    const [line] = await once(runner.stdout, "data");
    const name = String(line).trim();
    const docker = (...args: string[]) =>
      execFileSync("docker", args, { encoding: "utf8" }).trim();
    try {
      const running = () =>
        docker("inspect", "--format", "{{.State.Running}}", `${name}-proxy`);
      assert.equal(running(), "true");
      const settings = docker("inspect", name, `${name}-proxy`);
      assert.ok(!settings.includes("secret-key"));
      runner.kill("SIGKILL");
      for (let i = 0; running() === "true"; i++) {
        assert.ok(i < 20, "the proxy is still running");
        await sleep(250);
      }
    } finally {
      runner.kill("SIGKILL");
      docker("rm", "--force", name, `${name}-proxy`);
      docker("network", "rm", name);
    }
  });
});
