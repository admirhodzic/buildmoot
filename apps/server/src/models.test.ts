import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { TESTED_MODELS } from "@buildmoot/shared";
import { guard, isPublic, NotPublic } from "../../../sandbox/addresses.mjs";
import { checkModel } from "./keys.ts";

test("only addresses that everybody can reach are public", () => {
  for (const address of `0.0.0.0 10.1.2.3 100.64.0.1 127.0.0.1 127.255.0.9 169.254.169.254
    172.16.0.1 172.31.255.255 192.168.65.254 198.18.0.1 224.0.0.1 255.255.255.255 :: ::1 ::ffff:127.0.0.1
    ::ffff:8.8.8.8 64:ff9b::a00:1 fc00::1 fd12::1 fe80::1 ff02::1 2001::1 2001:db8::1 2002:7f00:1::
    localhost example.com`.split(/\s+/))
    assert.equal(isPublic(address), false, address);
  for (const address of `1.1.1.1 8.8.8.8 100.63.0.1 172.15.0.1 172.32.0.1 192.167.1.1
    2606:4700:4700::1111 2a00:1450:4001::1`.split(/\s+/))
    assert.equal(isPublic(address), true, address);
  assert.equal(isPublic("1.1.1.1", ["1.1.1.0/24"]), false);
  assert.equal(isPublic("8.8.8.8", ["1.1.1.0/24", "8.8.8.8"]), false);
  assert.throws(() => isPublic("8.8.8.8", ["nonsense"]));
});

test("no way of writing a private address gets past the guard", async () => {
  for (const url of [
    "https://127.0.0.1/v1",
    "https://2130706433/v1",
    "https://0x7f.1/v1",
    "https://0177.0.0.1/v1",
    "https://[::1]/v1",
    "https://[::ffff:10.0.0.1]/v1",
    "https://169.254.169.254/latest",
    "http://example.com/v1",
  ])
    assert.throws(() => guard(url), NotPublic, url);
  // A name shows only when it is looked up.
  for (const name of ["localhost", "localhost."])
    for (const all of [true, false])
      await assert.rejects(
        new Promise((resolve, reject) => {
          const { lookup } = guard(`https://${name}/v1`);
          lookup!(name, { all }, (error, found) =>
            error ? reject(error) : resolve(found),
          );
        }),
        NotPublic,
      );
  const network = { privateHosts: ["localhost:8000"] };
  assert.deepEqual(guard("http://localhost:8000/v1", network), {});
  assert.throws(() => guard("http://localhost:8001/v1", network), NotPublic);
});

test("a model is tried before it is saved, and nothing private is reached or repeated", async (t) => {
  const asked: { url?: string; key?: string; body: any }[] = [];
  let status = 200;
  const api = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const key = request.headers.authorization;
    asked.push({ url: request.url, key, body: JSON.parse(body) });
    response.writeHead(status, { location: "/elsewhere" });
    response.end("something secret");
  }).listen(0, "127.0.0.1");
  t.after(() => api.close());
  await once(api, "listening");
  const host = `127.0.0.1:${(api.address() as AddressInfo).port}`;
  const model = {
    ...{ ...TESTED_MODELS[0]!, url: `http://${host}/api/v1`, host: null },
  };
  const network = { privateHosts: [host] };
  assert.equal(await checkModel(model, "k", network), null);
  const [{ url, key, body } = assert.fail()] = asked;
  assert.deepEqual([url, key], ["/api/v1/chat/completions", "Bearer k"]);
  assert.equal(body.model, "z-ai/glm-5.4");

  for (const [answer, problem] of [
    [401, /did not accept this key/],
    [402, /no credit/],
    [404, /does not offer this model/],
    [302, /error 302/],
    [500, /error 500/],
  ] as const) {
    status = answer;
    const said = await checkModel(model, "k", network);
    assert.match(said!, problem);
    assert.ok(!said!.includes("secret"));
  }
  const { length } = asked;
  assert.ok(asked.every((x) => x.url !== "/elsewhere"));

  for (const url of [model.url, model.url.replace("http:", "https:")])
    assert.match((await checkModel({ ...model, url }, "k"))!, /cannot be used/);
  const named = { ...model, url: "https://localhost/v1" };
  assert.match((await checkModel(named, "k"))!, /cannot be used/);
  assert.equal(asked.length, length);
});
