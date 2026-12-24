import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ClientError } from "@buildmoot/shared";
import { App } from "./App.tsx";
import "./style.css";

function send(error: unknown) {
  const { message, stack } =
    error instanceof Error ? error : new Error(String(error));
  const body: ClientError = {
    message: message.slice(0, 2000),
    stack: stack?.slice(0, 20000),
    path: location.pathname.slice(0, 500),
  };
  fetch("/api/client-errors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});
}
addEventListener("error", (e) => send(e.error ?? e.message));
addEventListener("unhandledrejection", (e) => send(e.reason));

createRoot(document.getElementById("root")!, { onUncaughtError: send }).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
