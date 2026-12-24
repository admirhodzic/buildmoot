import { useEffect, useState, type MouseEvent } from "react";

/** The session that the address names, or null for the home page. */
const read = () =>
  location.pathname.match(/^\/sessions\/([0-9a-f-]{36})\/?$/i)?.[1] ?? null;

export const sessionPath = (id: string) => `/sessions/${id}`;

/** Changes the page without loading everything again. The browser's back button works as usual. */
export function go(path: string) {
  history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
  scrollTo(0, 0);
}

export function useSessionId(): string | null {
  const [id, setId] = useState(read);
  useEffect(() => {
    const update = () => setId(read());
    addEventListener("popstate", update);
    return () => removeEventListener("popstate", update);
  }, []);
  return id;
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
