// What only E2B needs. Runs with `npm run test:sandbox` when SANDBOX_PROVIDER is e2b. Needs E2B_API_KEY
// and `npm run sandbox:build:e2b`, and costs about a cent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import type { WebSocket } from "ws";
import { Link } from "../../../sandbox/relay/link.mjs";
import { inputOf, type Sandbox } from "./sandbox.ts";

const skip = process.env.SANDBOX_PROVIDER !== "e2b";
const { createE2BSandbox } = skip ? ({} as never) : await import("./e2b.ts");
const { Sandbox: Machine } = skip ? ({} as never) : await import("e2b");
const allow = ["registry.npmjs.org"];
const { signal } = new AbortController();

const machinesOf = async (name: string) => {
  const query = { metadata: { buildmoot: name } };
  return Machine.list({ query }).nextItems();
};
const shell = (sandbox: Sandbox) => async (script: string) => {
  let output = "";
  const onOutput = (text: string) => void (output += text);
  const code = await sandbox.exec(script, { onOutput });
  return { code, output: output.trim() };
};

describe("e2b", { skip, concurrency: 3 }, () => {
  test("work goes on where it was when the connection comes back", async () => {
    // Keeps every connection of this sandbox, to break it.
    const { attach, follow } = Link.prototype;
    let current: WebSocket | undefined;
    let isDown = false;
    const mine = new WeakSet<Link>();
    Link.prototype.follow = function (socket) {
      if (!current) mine.add(this);
      if (isDown && mine.has(this)) socket.terminate();
      return follow.call(this, socket);
    };
    Link.prototype.attach = function (socket, received) {
      if (mine.has(this)) current = socket;
      return attach.call(this, socket, received);
    };
    const sandbox = await createE2BSandbox({ allow, signal });
    try {
      const sh = shell(sandbox);
      const content = randomBytes(1_500_000);
      let copy = "";
      let cuts = 0;
      const breaking = (async () => {
        for (; cuts < 4; cuts++) {
          await sleep(1000);
          current!.terminate();
        }
        isDown = true;
        current!.terminate();
        await sleep(20_000);
        isDown = false;
      })();
      const [counted, , packed] = await Promise.all([
        sh("for i in $(seq 250); do echo $i; sleep 0.1; done"),
        sandbox.exec("sha256sum", {
          input: inputOf(content),
          onOutput: (text) => (copy += text),
        }),
        sh("npm pack --silent typescript@5.9.2 && tar tzf *.tgz | wc -l"),
        breaking,
      ]);
      assert.equal(
        counted.output,
        Array.from({ length: 250 }, (_, i) => i + 1).join("\n"),
      );
      const hash = createHash("sha256").update(content).digest("hex");
      assert.ok(copy.startsWith(hash));
      assert.match(packed.output, /typescript-5\.9\.2\.tgz\n\d+$/);
    } finally {
      Object.assign(Link.prototype, { attach, follow });
      await sandbox.remove();
    }
    // E2B's list can be a few seconds behind.
    for (let i = 0; (await machinesOf(sandbox.name)).length; i++) {
      assert.ok(i < 20, "the machine is still there");
      await sleep(500);
    }
  });

  test("programs cannot stop the relay, take its place or become administrator", async () => {
    const sandbox = await createE2BSandbox({ allow: [], signal });
    try {
      const sh = shell(sandbox);
      const [relay] = (await sh("pgrep -f relay.mjs || true")).output.split(
        "\n",
      );
      const pid =
        relay ||
        (await sh("grep -la relay.mjs /proc/[0-9]*/cmdline")).output.split(
          "/",
        )[2];
      assert.match(pid!, /^\d+$/);
      for (const script of [
        `kill -9 ${pid}`,
        `cat /proc/${pid}/environ`,
        "sudo -n true",
        "su -c true",
        "su user -c 'sudo -n true'",
        "echo x >> /etc/hosts",
        "echo nameserver 8.8.8.8 > /etc/resolv.conf",
        "echo x >> /opt/buildmoot-relay/relay.mjs",
      ])
        assert.notEqual((await sh(`${script} < /dev/null`)).code, 0, script);
      // Names of the relay's helpers that come first in the path.
      await sh(
        "for f in choom setpriv prlimit; do printf '#!/bin/sh\\nid -un' > /usr/local/bin/$f; chmod +x /usr/local/bin/$f; done",
      );
      assert.equal((await sh("id -un")).output, "node");
      const upgrade = (secret: string) =>
        sh(
          `node -e 'const r=require("http").get({host:"127.0.0.1",port:8081,path:"/?received=0",headers:{connection:"Upgrade",upgrade:"websocket","sec-websocket-version":13,"sec-websocket-key":"AAAAAAAAAAAAAAAAAAAAAA==","x-relay-secret":"${secret}"}});r.on("upgrade",()=>{console.log("OPEN");process.exit()});r.on("error",(e)=>{console.log(e.code);process.exit()})'`,
        );
      assert.equal((await upgrade("guess")).output, "ECONNRESET");
      // E2B's own service in the machine starts programs too, for whoever has its token.
      const { output: started } = await sh(
        `curl --version > /dev/null 2>&1; node -e 'fetch("http://127.0.0.1:49983/process.Process/List",{method:"POST",headers:{"content-type":"application/json",authorization:"Basic "+btoa("root:")},body:"{}"}).then(r=>console.log(r.status),e=>console.log("closed"))'`,
      );
      assert.match(started, /^(401|403|closed)$/);

      // What uses too much is ended, and the sandbox goes on.
      await sh(
        "node --max-old-space-size=8000 -e 'const a=[];for(;;)a.push(Buffer.alloc(5e7,1))'",
      );
      await sh("i=0; while [ $i -lt 700 ]; do sleep 3 & i=$((i+1)); done");
      await sleep(3000);
      assert.deepEqual(await sh("echo fine"), { code: 0, output: "fine" });
    } finally {
      await sandbox.remove();
    }
  });

  test("when a runner is killed, its sandbox loses all access at once and is gone soon", async () => {
    const script = `
      const { createE2BSandbox } = await import(${JSON.stringify(new URL("e2b.ts", import.meta.url).href)});
      const signal = new AbortController().signal;
      const { name, exec, start } = await createE2BSandbox({ allow: ${JSON.stringify(allow)}, signal, lifetimeMs: 20_000 });
      start(["sh", "-c", 'while true; do node -e "$1"; sleep 0.5; done', "sh",
        'const r=require("http").request({host:"proxy",port:8080,method:"CONNECT",path:"registry.npmjs.org:443",timeout:1500});const end=(x)=>{require("fs").appendFileSync("/work/log",x+"\\\\n");process.exit()};r.on("connect",(a)=>end(a.statusCode)).on("error",()=>end("no")).on("timeout",()=>end("no")).end()',
      ], { cwd: "/work", env: {} });
      while (await exec("grep 200 /work/log")) await new Promise((r) => setTimeout(r, 200));
      console.log(name);
      setInterval(() => {}, 1000);`;
    const runner = spawn(process.execPath, [
      ...["--experimental-strip-types", "--input-type=module"],
      ...["--disable-warning=ExperimentalWarning", "--eval", script],
    ]);
    runner.stderr.pipe(process.stderr);
    const [line] = await once(runner.stdout, "data");
    const [found] = await machinesOf(String(line).trim());
    const machine = await Machine.connect(found!.sandboxId, {
      timeoutMs: 1000, // does not shorten its time
    });
    // It lives on for a while without a runner, as it must for a short break.
    await sleep(8000);
    runner.kill("SIGKILL");
    const killed = Date.now();
    await sleep(3000);
    const mark = "echo mark | tee -a /work/log";
    await machine.commands.run(mark, { user: "root" });
    await sleep(6000);
    const { stdout } = await machine.commands.run("cat /work/log", {
      user: "root",
    });
    const [before, after] = stdout.split("mark");
    assert.match(before!, /200/);
    assert.match(after!, /no/);
    assert.doesNotMatch(after!, /200/);
    while ((await machinesOf(String(line).trim())).length) {
      assert.ok(Date.now() - killed < 40_000, "the machine is still there");
      await sleep(1000);
    }
  });

  test("people are told when the server's key does not work", async () => {
    const { E2B_API_KEY } = process.env;
    process.env.E2B_API_KEY = `e2b_${"0".repeat(40)}`;
    try {
      const making = createE2BSandbox({ allow, signal });
      await assert.rejects(making, /key for E2B does not work/);
    } finally {
      process.env.E2B_API_KEY = E2B_API_KEY;
    }
  });
});
