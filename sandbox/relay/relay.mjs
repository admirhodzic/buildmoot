// Runs in a hosted sandbox, which has no way out of its own. The runner connects to it from outside.
//
// 1. What programs send to http://proxy:8080 goes to the proxy, which runs beside the runner.
// 2. It starts the programs that the runner asks for, as a user who cannot touch this relay.
//
// Nothing secret is in here. Whoever took this over would reach only what the proxy allows anyway.
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { WebSocketServer } from "ws";
import { join, Link, MAX_MESSAGE } from "./link.mjs";

const digest = (text) => createHash("sha256").update(text).digest();
const { RELAY_SECRET, ...inherited } = process.env;
if (!RELAY_SECRET) throw new Error("RELAY_SECRET is missing");
const secret = digest(RELAY_SECRET);
/** What the Dockerfile sets for all programs. */
const settings = JSON.parse(
  readFileSync(new URL("env.json", import.meta.url), "utf8"),
);
const user = { HOME: "/home/node", USER: "node", LOGNAME: "node" };

appendFileSync("/etc/hosts", "127.0.0.1 proxy\n");
writeFileSync("/etc/resolv.conf", ""); // names are looked up by the proxy
writeFileSync("/proc/self/oom_score_adj", "-900"); // programs that use too much memory end first

const link = new Link(1, start);
link.on("failed", () => process.exit(1));

net
  .createServer({ allowHalfOpen: true }, (socket) => join(socket, link.open()))
  .listen(8080, "127.0.0.1");

const sockets = new WebSocketServer({
  ...{ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false },
});
http
  .createServer((_, response) => response.writeHead(404).end())
  .on("upgrade", (request, socket, head) => {
    // Programs in the sandbox can get here too, but they do not know the secret.
    const given = String(request.headers["x-relay-secret"]);
    if (!timingSafeEqual(digest(given), secret)) return socket.destroy();
    sockets.handleUpgrade(request, socket, head, (runner) => {
      const { searchParams } = new URL(request.url, "http://relay");
      runner.send(String(link.received));
      try {
        link.attach(runner, Number(searchParams.get("received")));
      } catch (error) {
        link.fail(error);
      }
    });
  })
  .listen(8081, "127.0.0.1");

/** Runs a program without any way to more rights. Tells its exit code once all its output is sent. */
function start(channel, { command, cwd, env }) {
  // With full paths, because at E2B every user can write to /usr/local.
  const child = spawn(
    "/usr/bin/choom",
    [
      ...["--adjust=0", "--", "/usr/bin/setpriv", "--reuid=node"],
      ...["--regid=node", "--init-groups", "--no-new-privs"],
      ...["/usr/bin/prlimit", "--nproc=512"],
      ...command,
    ],
    {
      cwd,
      env: { ...inherited, ...settings, ...user, ...env },
      detached: true, // a process group of its own, so that all of it can be ended
    },
  );
  let hasExited = false;
  let errors = "";
  child.stdin.on("error", () => {});
  channel.pipe(child.stdin);
  child.stdout.pipe(channel, { end: false });
  child.stderr.setEncoding("utf8").on("data", (text) => {
    errors = (errors + text).slice(-2000);
  });
  const finish = (code) => {
    if (channel.writableEnded || channel.destroyed) return;
    channel.note({ code, errors });
    channel.end();
  };
  child.on("error", (error) => {
    errors = String(error);
    finish(127);
  });
  child.on("close", (code) => finish(code ?? 1));
  child.on("exit", (code) => {
    hasExited = true;
    // Something that it left running can hold its output open for ever.
    let last = Date.now();
    child.stdout.on("data", () => void (last = Date.now()));
    const wait = setInterval(() => {
      if (channel.writableNeedDrain) last = Date.now();
      if (Date.now() - last < 2000 && !channel.destroyed) return;
      clearInterval(wait);
      child.stdout.destroy();
      finish(code ?? 1);
    }, 200);
    child.on("close", () => clearInterval(wait));
  });
  channel.on("close", () => {
    if (hasExited || !child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {} // it ended by itself
  });
}
