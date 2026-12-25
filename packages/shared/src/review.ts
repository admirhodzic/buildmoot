import type { Finding } from "./events.ts";
import { objectOf, parsed, textOf, Wrong } from "./plan.ts";

const MAX_FINDINGS = 30;

/** Reads the file that a reviewing agent wrote. Returns what is wrong with it, in words for the agent. */
export const readReview = (text: string): Finding[] | string =>
  parsed(() => {
    const { findings } = objectOf(JSON.parse(text), "The file");
    if (!Array.isArray(findings))
      throw new Wrong('"findings" has to be a list. It can be empty.');
    if (findings.length > MAX_FINDINGS)
      throw new Wrong(
        `More than ${MAX_FINDINGS} findings are too many. Keep the ones that matter most.`,
      );
    return findings.map((value, i) => {
      const name = `Finding number ${i + 1}`;
      const { file, line, text } = objectOf(value, name);
      const isLine = typeof line === "number" && Number.isInteger(line);
      if (line !== null && line !== undefined && !(isLine && line > 0))
        throw new Wrong(`The "line" of ${name} has to be a number or null.`);
      return {
        id: crypto.randomUUID(),
        file: textOf(file, `The "file" of ${name}`, 500).replace(/^\.\//, ""),
        line: isLine ? line : null,
        text: textOf(text, `The "text" of ${name}`, 4000),
      };
    });
  });
