import { useEffect, useState } from "react";
import type { Health } from "@buildmoot/shared";
import { Pill } from "./ui.tsx";

type State = "checking" | "ok" | "down" | "unknown";
const LABEL: Record<State, string> = {
  checking: "Checking…",
  ok: "Working",
  down: "Not responding",
  unknown: "Unknown",
};

async function loadHealth(signal: AbortSignal): Promise<Record<string, State>> {
  try {
    const r = await fetch("/api/health", { signal });
    // 503 still carries a health report. Anything else means the backend did not answer.
    if (!r.ok && r.status !== 503) throw new Error(`status ${r.status}`);
    const health = (await r.json()) as Health;
    return { Backend: "ok", Database: health.database, Runner: health.runner };
  } catch {
    return { Backend: "down", Database: "unknown", Runner: "unknown" };
  }
}

/** Whether each part of Buildmoot is running, looked up again every few seconds. */
export function useHealth(): Record<string, State> {
  const [parts, setParts] = useState<Record<string, State>>({
    Backend: "checking",
    Database: "checking",
    Runner: "checking",
  });

  useEffect(() => {
    const stop = new AbortController();
    const load = async () => {
      const next = await loadHealth(
        AbortSignal.any([stop.signal, AbortSignal.timeout(4500)]),
      );
      if (!stop.signal.aborted) setParts(next);
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      stop.abort();
      clearInterval(timer);
    };
  }, []);

  return parts;
}

const TONES = {
  checking: "quiet",
  ok: "good",
  down: "bad",
  unknown: "quiet",
} as const;

/** Shows whether each part of Buildmoot is running. */
export function Status() {
  return (
    <ul className="rows" aria-live="polite">
      {Object.entries(useHealth()).map(([name, state]) => (
        <li key={name}>
          <span>{name}</span>
          <Pill tone={TONES[state]}>{LABEL[state]}</Pill>
        </li>
      ))}
    </ul>
  );
}
