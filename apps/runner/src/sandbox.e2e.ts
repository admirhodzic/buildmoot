// Opens the stand-in's private repository in a real sandbox and tries to break the rules from inside.
// Needs Docker and `npm run sandbox:build`. Run it with `npm run test:sandbox`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { TESTED_MODELS } from "@buildmoot/shared";
import {
  createFakeGitHub,
  FAKE_APP,
  FAKE_REPOSITORIES,
  INSTALLATION,
} from "../../server/src/fake-github.ts";
import { readPatch } from "../../web/src/patch.ts";
import {
  ChangesTooLarge,
  collectChanges,
  ignoreLeftovers,
  openRepository,
  REPOSITORY,
  runCheckout,
  StartNotFound,
  type CheckoutContext,
} from "./checkout.ts";
import { openCode } from "./combine.ts";
import { endCommands } from "./codex.ts";
import { createDockerSandbox, removeExpiredSandboxes } from "./docker.ts";
import { collectFiles, FILES, putFiles, type Given } from "./files.ts";

const fake = createFakeGitHub("http://localhost:5173/auth/github/callback");
const signal = new AbortController().signal;
const allow = ["registry.npmjs.org"];
let context: CheckoutContext;
const job = {
  id: "job",
  githubId: FAKE_REPOSITORIES[0]!.id,
  installationId: INSTALLATION,
  fullName: "ana/private-app",
  defaultBranch: "main",
  setupCommand:
    "npm install --no-audit --no-fund && node -p 'require(`is-odd`)(3)'",
};

before(async () => {
  fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  const app = {
    clientId: FAKE_APP.clientId,
    privateKey: fake.privateKey,
    url,
    apiUrl: url,
  };
  context = {
    app,
    allow,
    minutes: 2,
    stop: signal,
    createSandbox: createDockerSandbox,
  };
});
after(() => fake.close());

describe("sandbox", { concurrency: 2 }, () => {
  test("a private repository opens and its setup command runs", async () => {
    const result = await runCheckout(job, context);
    assert.equal(result.problem, null, result.output);
    assert.equal(result.commit, fake.commit);
    assert.match(result.output, /true/);
  });

  test("the sandbox holds the code but no credential, and has no other way out", async () => {
    const sandbox = await createDockerSandbox({ allow, signal });
    try {
      await openRepository(sandbox, context.app!, job, signal);
      const sh = async (script: string) => {
        let output = "";
        const code = await sandbox.exec(script, {
          cwd: REPOSITORY,
          onOutput: (x) => (output += x),
        });
        return { code, output: output.trim() };
      };
      assert.match((await sh("cat secret-plan.txt")).output, /invited people/);
      assert.equal(
        (await sh("git status --porcelain && git remote")).output,
        "",
      );
      assert.equal((await sh("id -un")).output, "node");

      // Finding the plan proves that the search works. None of the others may be there.
      const token = [...fake.tokens.keys()].at(-1)!.slice(4);
      for (const text of [
        "invited people",
        token,
        "ghs_",
        "x-access-token",
        "PRIVATE KEY",
      ]) {
        const { output } = await sh(
          `(env; cat .git/config; grep -rsah -- "${text}" /work /tmp /home /etc) | grep -ac -- "${text}"`,
        );
        assert.equal(
          output !== "0",
          text === "invited people",
          `${text}: ${output}`,
        );
      }

      const connect = (host: string, port: number) =>
        sh(
          `node -e 'const s=require("net").connect(${port},"${host}",()=>{console.log("CONNECTED");process.exit()});s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),3000)'`,
        );
      const port = (fake.server.address() as AddressInfo).port;
      const [direct, host, proxy, blocked, allowed] = await Promise.all([
        connect("1.1.1.1", 443),
        connect("host.docker.internal", port),
        connect("proxy", 8080),
        sh("git ls-remote https://github.com/git/git HEAD"),
        sh("npm view is-odd version"),
      ]);
      assert.equal(direct.output, "");
      assert.equal(host.output, "");
      assert.equal(proxy.output, "CONNECTED");
      assert.match(blocked.output, /403/);
      assert.match(allowed.output, /\d+\.\d+\.\d+/);

      // Even an agent that commits and somehow has a credential cannot push.
      const name = "ana/private-app.git";
      const login = `x-access-token:ghs_${token}`;
      const pushes = await Promise.all(
        [
          `https://github.com/${name}`,
          `http://${login}@host.docker.internal:${port}/${name}`,
        ].map((to) =>
          sh(
            `git -c user.name=x -c user.email=x@x commit -q --allow-empty -m x; timeout 20 git push ${to} HEAD:refs/heads/main HEAD:refs/heads/agent`,
          ),
        ),
      );
      for (const { code, output } of pushes) assert.notEqual(code, 0, output);
      assert.equal(
        execFileSync("git", ["-C", fake.bare, "for-each-ref"], {
          encoding: "utf8",
        }).trim(),
        `${fake.commit} commit\trefs/heads/main`,
      );
    } finally {
      await sandbox.remove();
    }
  });

  test("a model's address cannot lead to this computer or the networks around it", async () => {
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.destroy();
    }).listen(0);
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    // The last one is where many clouds give out the credentials of their servers.
    const hosts = `host.docker.internal:${port} 172.17.0.1:${port} 127.0.0.1:8080 169.254.169.254`;
    try {
      for (const host of hosts.split(" ")) {
        const url = `https://${host}/v1`;
        const open = { ...TESTED_MODELS[0]!, url, host: null };
        const sandbox = await createDockerSandbox({
          ...{ allow, signal },
          model: {
            ...{ provider: "open", key: "test-key", url, open },
            ...{ limit: 5_000_000, onUsage: () => {} },
          },
        });
        try {
          let answer = "";
          await sandbox.exec(
            `node -e 'const [url, token, body] = process.argv.slice(1);
              const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
              fetch(url + "/chat/completions", { method: "POST", headers, body })
                .then(async (r) => console.log(await r.text(), r.status))' "$@"`,
            {
              args: [
                sandbox.model.url,
                sandbox.model.token,
                JSON.stringify({
                  ...{ model: open.model, max_tokens: 10 },
                  messages: [{ role: "user", content: "Hi" }],
                }),
              ],
              onOutput: (text) => (answer += text),
            },
          );
          // Not every Docker knows the first name.
          if (/ 502\n$/.test(answer)) assert.match(host, /internal/);
          else assert.match(answer, /the model cannot be used: .* 403\n$/);
        } finally {
          await sandbox.remove();
        }
      }
      assert.equal(connections, 0);
    } finally {
      server.close();
    }
  });

  test("changes are saved and put back exactly, without what setup left behind", async () => {
    const open = async () => {
      const sandbox = await createDockerSandbox({ allow, signal });
      const commit = await openRepository(sandbox, context.app!, job, signal);
      const sh = async (script: string) => {
        let output = "";
        const onOutput = (x: string) => void (output += x);
        const code = await sandbox.exec(script, { cwd: REPOSITORY, onOutput });
        assert.equal(code, 0, output);
        return output.trim();
      };
      return { sandbox, commit, sh };
    };
    const [one, two] = await Promise.all([open(), open()]);
    try {
      await one.sh(
        "mkdir 'node modules'; echo x > 'node modules/[a]*'; echo x > '!lock #1'",
      );
      await ignoreLeftovers(one.sandbox);
      const nothing = await collectChanges(one.sandbox, one.commit);
      assert.deepEqual(nothing, {
        files: 0,
        added: 0,
        removed: 0,
        patch: Buffer.alloc(0),
      });
      await one.sh(`set -e
        git config user.name x; git config user.email x@x
        git config diff.noprefix true; git config color.ui always
        git config diff.renames false; git config diff.context 0
        mkdir src; printf 'no newline' > 'src/ž [1].txt'; printf 'a\\r\\nb  \\n' > crlf.txt
        git add src; git commit -qm 'Claude can commit too'
        head -c 5000 /dev/urandom > image.bin
        git mv secret-plan.txt plan.txt; sed -i s/private-app/other-app/ package.json
        printf '#!/bin/sh' > run.sh; chmod +x run.sh; ln -s run.sh link; touch empty`);
      // Looking while the agent works finds the same, and leaves its own Git alone.
      const own = "find .git -type f | sort | xargs -d '\\n' sha1sum";
      const untouched = await one.sh(own);
      const isWorking = true;
      const live = await collectChanges(one.sandbox, one.commit, { isWorking });
      assert.equal(await one.sh(own), untouched);
      assert.equal(await one.sh("ls /tmp | grep tmp || true"), "");
      const changes = await collectChanges(one.sandbox, one.commit);
      assert.deepEqual(live, changes);
      // This is what anyone gets from Git, without the settings that Claude changed.
      const plain = await one.sh(
        `git config --unset diff.noprefix; git config --unset color.ui
         git config --unset diff.renames; git config --unset diff.context
         git diff --cached --binary ${one.commit} | base64 --wrap=0`,
      );
      assert.equal(changes.patch.toString("base64"), plain);
      const files = readPatch(String(changes.patch));
      assert.deepEqual(
        files.map((f) => [f.status, f.path, f.added, f.removed]),
        [
          ["new", "crlf.txt", 2, 0],
          ["new", "empty", 0, 0],
          ["new", "image.bin", 0, 0],
          ["new", "link", 1, 0],
          ["changed", "package.json", 1, 1],
          ["renamed", "plan.txt", 0, 0],
          ["new", "run.sh", 1, 0],
          ["new", "src/ž [1].txt", 1, 0],
        ],
      );
      assert.deepEqual(
        [changes.files, changes.added, changes.removed],
        [8, 6, 1],
      );
      assert.ok(!changes.patch.includes("node modules"));
      await openCode(
        two.sandbox,
        { commit: two.commit, patch: Buffer.alloc(0) },
        { commit: two.commit, base: Buffer.alloc(0), patch: changes.patch },
      );
      const tree = "git add --all; git write-tree";
      assert.equal(await two.sh(tree), await one.sh(tree));
      assert.deepEqual(await collectChanges(two.sandbox, two.commit), changes);

      await one.sh("head -c 6000000 /dev/urandom > large.bin");
      await assert.rejects(
        collectChanges(one.sandbox, one.commit),
        ChangesTooLarge,
      );
      await assert.rejects(
        openCode(two.sandbox, {
          commit: "0".repeat(40),
          patch: changes.patch,
        }),
        StartNotFound,
      );
    } finally {
      await Promise.all([one.sandbox.remove(), two.sandbox.remove()]);
    }
  });

  test("files go in and come out exactly, and nothing outside their folder does", async () => {
    const sandbox = await createDockerSandbox({ allow, signal });
    try {
      const given: Given = new Map();
      const file = (name: string, content: Buffer, version = 1) => ({
        ...{ fileId: name, version, name, content },
      });
      const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
      const large = Buffer.alloc(9 * 1024 * 1024, "ž");
      const files = [
        file("a b/Žurnal “1”.bin", all),
        file("large.txt", large),
        file("plan.md", Buffer.from("One")),
      ];
      const places = await putFiles(sandbox, given, files, "given");
      assert.deepEqual(
        places,
        files.map((f) => f.name),
      );
      const none = { files: [], unsaved: [] };
      assert.deepEqual(await collectFiles(sandbox, given), none);

      const again = [file("plan.md", Buffer.from("Two"), 2)];
      const second = await putFiles(sandbox, given, again, "message-7");
      assert.deepEqual(second, ["message-7/plan.md"]);
      const script = `printf Three > plan.md; cp "a b/Žurnal “1”.bin" new.bin
        ln -s /etc/passwd link; ln -s /etc folder; mkfifo pipe; echo x > .env
        mkdir -p node_modules/x out && echo x > node_modules/x/y
        echo x > out/z; head -c 10485761 /dev/zero > huge`;
      assert.equal(await sandbox.exec(script, { cwd: FILES }), 0);
      const { files: made, unsaved } = await collectFiles(sandbox, given);
      assert.deepEqual(made.map((f) => f.name).sort(), [
        ...["new.bin", "out/z", "plan.md"],
      ]);
      const [bin, , plan] = made.sort((x, y) => (x.name < y.name ? -1 : 1));
      assert.ok(bin!.content.equals(all));
      assert.equal(plan!.base!.version, 1);
      assert.deepEqual(
        unsaved.map((f) => f.name),
        ["huge"],
      );
      const many = "for i in $(seq 250); do echo $i > n$i.txt; done";
      await sandbox.exec(many, { cwd: FILES });
      const some = await collectFiles(sandbox, given);
      assert.ok(some.files.length <= 200 && some.unsaved.length > 0);
    } finally {
      await sandbox.remove();
    }
  });

  test("a script gets all of its input, and its end even if Docker loses it", async () => {
    const sandbox = await createDockerSandbox({ allow: [], signal });
    try {
      const read = async (size: number, content: string) => {
        let output = "";
        const stream = new PassThrough();
        stream.write(content); // and never ends
        const script = 'cat; echo "$1"; exit 7';
        const code = await sandbox.exec(script, {
          ...{ args: ["a b"], input: { size, stream } },
          onOutput: (text) => (output += text),
        });
        return [code, output];
      };
      assert.deepEqual(await read(0, ""), [7, "a b\n"]);
      assert.deepEqual(await read(3, "ž\n"), [7, "ž\na b\n"]);
    } finally {
      await sandbox.remove();
    }
  });

  test("a setup command that fails or runs too long is stopped and reported", async () => {
    const [failed, slow] = await Promise.all([
      runCheckout(
        { ...job, setupCommand: "echo no such thing; exit 7" },
        context,
      ),
      runCheckout(
        { ...job, setupCommand: "echo started; sleep 100" },
        { ...context, minutes: 0.4 },
      ),
    ]);
    assert.match(failed.problem!, /exit code 7/);
    assert.match(failed.output, /no such thing/);
    assert.match(slow.problem!, /longer than/);
  });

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

  test("what Codex started is ended, wherever it hides, and nothing else is", async () => {
    const sandbox = await createDockerSandbox({ allow: [], signal });
    try {
      const running = async () => {
        let output = "";
        await sandbox.exec(
          `for p in /proc/[0-9]*; do
             if [ "$(cat $p/comm 2>/dev/null)" = sleep ]; then tr '\\0' ' ' < $p/cmdline; echo; fi
           done | grep -o '[0-9]\\+' | sort`,
          { onOutput: (text) => (output += text) },
        );
        return output.trim().split("\n");
      };
      await sandbox.exec("(sleep 1001 > /dev/null 2>&1 &)"); // from a setup command
      await sleep(100);
      // Stands in for Codex by its name. Two of the commands no longer belong to it.
      const codex = sandbox.start(
        [
          ...["sh", "-c"],
          `cp /bin/bash /tmp/codex
           cp /bin/bash /tmp/codex-code-mode
           exec /tmp/codex -c '/tmp/codex-code-mode -c "sleep 1002; true" & (sleep 1003 &); (setsid sleep 1004 &); sh -c "sleep 1005; true"; read x'`,
        ],
        { cwd: "/work", env: {} },
      );
      for (let i = 0; (await running()).length < 5; i++) {
        assert.ok(i < 40, String(await running()));
        await sleep(100);
      }
      await endCommands(sandbox);
      assert.deepEqual(await running(), ["1001"]);
      let names = "";
      await sandbox.exec("cat /proc/[0-9]*/comm", {
        onOutput: (text) => (names += text),
      });
      assert.match(names, /^codex$/m); // it can go on
      codex.input.end();
      await codex.closed;
      await endCommands(sandbox); // also when it is gone
    } finally {
      await sandbox.remove();
    }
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
