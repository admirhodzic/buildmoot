import { useEffect, useMemo, useState, type MouseEvent } from "react";

/** What a session's page shows beside the conversation, or in its place on a small screen. */
export type View =
  | { name: "conversation" | "tasks" | "files" | "code" }
  /** One task, by its id. */
  | { name: "task"; id: string }
  /** One file, or what one version of it changed. */
  | { name: "file"; id: string; version?: number };
export const SETTINGS = [
  "repositories",
  "agents",
  "models",
  "people",
  "system",
] as const;
export type SettingsPart = (typeof SETTINGS)[number];
export type Route =
  | { page: "home" }
  | { page: "settings"; part: SettingsPart }
  | { page: "session"; id: string; view: View };

const PARTS = ["tasks", "files", "code"] as const;

export function readRoute(path: string, hash: string): Route {
  const id = path.match(/^\/sessions\/([0-9a-f-]{36})\/?$/i)?.[1];
  const settings = path.match(/^\/settings(?:\/([a-z]+))?\/?$/);
  if (settings) {
    // Without a part it is the first one. The parts were once places on one page, such as "#agents".
    const wanted = settings[1] ?? (hash.slice(1) || SETTINGS[0]);
    const part = SETTINGS.find((name) => name === wanted);
    if (part) return { page: "settings", part };
    if (!settings[1]) return { page: "settings", part: SETTINGS[0] };
  }
  if (!id) return { page: "home" };
  const task = hash.match(/^#tasks\/([0-9a-f-]{36})$/i)?.[1];
  const file = hash.match(/^#files\/([0-9a-f-]{36})(?:\/(\d{1,9}))?$/i);
  const part = PARTS.find((name) => hash === `#${name}`);
  const view: View = task
    ? { name: "task", id: task }
    : file
      ? {
          ...{ name: "file", id: file[1]! },
          ...(file[2] && { version: Number(file[2]) }),
        }
      : { name: part ?? "conversation" };
  return { page: "session", id, view };
}

export const sessionPath = (
  id: string,
  view: View = { name: "conversation" },
) =>
  `/sessions/${id}${
    view.name === "conversation"
      ? ""
      : view.name === "task"
        ? `#tasks/${view.id}`
        : view.name === "file"
          ? `#files/${view.id}${view.version ? `/${view.version}` : ""}`
          : `#${view.name}`
  }`;

export const settingsPath = (part: SettingsPart) => `/settings/${part}`;

/** Changes the page without loading everything again. The browser's back button works as usual. */
export function go(path: string) {
  history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}

export function useRoute(): Route {
  const [address, setAddress] = useState(location.pathname + location.hash);
  useEffect(() => {
    const update = () => setAddress(location.pathname + location.hash);
    addEventListener("popstate", update);
    return () => removeEventListener("popstate", update);
  }, []);
  return useMemo(() => {
    const [path = "", hash = ""] = address.split(/(?=#)/);
    return readRoute(path, hash);
  }, [address]);
}

/** For links inside the app. Opening one in a new tab still works. */
export const follow = (path: string) => ({
  href: path,
  onClick: (e: MouseEvent) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go(path);
  },
});
