import { memo } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * What an agent wrote. HTML in it is shown as text. Images are left out, because loading one could
 * send something from the session to another site.
 */
export const AgentText = memo(({ text }: { text: string }) => (
  <div className="agent-text">
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        img: ({ alt }) => <>[image: {alt}]</>,
        a: ({ href, children }) => (
          <a href={href} title={href} target="_blank" rel="noreferrer">
            {children}
          </a>
        ),
        // The page has its own headings, and these should not get mixed up with them.
        ...Object.fromEntries(
          ["h1", "h2", "h3", "h4", "h5", "h6"].map((h) => [
            h,
            ({ children }: { children?: React.ReactNode }) => (
              <p>
                <strong>{children}</strong>
              </p>
            ),
          ]),
        ),
      }}
    >
      {text.replace(/^\W*NEEDS A PERSON:\W*/gm, "**Question:** ")}
    </Markdown>
  </div>
));
