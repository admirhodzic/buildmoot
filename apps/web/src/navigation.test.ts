import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readRoute,
  sessionPath,
  SETTINGS,
  settingsPath,
  type View,
} from "./navigation.ts";

test("every page and part of a session has its own address", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const views: View[] = [
    ...[{ name: "conversation" }, { name: "tasks" }, { name: "code" }],
    { name: "files" },
    { name: "task", id },
    ...[
      { name: "file", id },
      { name: "file", id, version: 12 },
    ],
  ] as View[];
  for (const view of views) {
    const [path, hash = ""] = sessionPath(id, view).split(/(?=#)/);
    assert.deepEqual(readRoute(path!, hash), { page: "session", id, view });
  }
  for (const path of ["/", "/sessions/x", "/settings/x"])
    assert.deepEqual(readRoute(path, "#tasks"), { page: "home" });
});

test("every part of the settings has its own address, and older ones still work", () => {
  for (const part of SETTINGS) {
    const route = { page: "settings", part };
    assert.deepEqual(readRoute(settingsPath(part), ""), route);
    assert.deepEqual(readRoute("/settings", `#${part}`), route);
  }
  for (const hash of ["", "#other"])
    assert.deepEqual(readRoute("/settings", hash), {
      ...{ page: "settings", part: "repositories" },
    });
});
