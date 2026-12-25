import { memo } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { lookOf } from "@buildmoot/shared";
import { useSession } from "./context.ts";
import { newest, type SessionFile } from "./files.ts";
import { contentUrl } from "./Files.tsx";
import { follow, sessionPath } from "./navigation.ts";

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

/** A name in a document can be written as a part of an address, such as "my%20picture.png". */
function findFile(files: Map<string, SessionFile>, address: string) {
  let name = address.replace(/^\.\//, "").replace(/[?#].*$/, "");
  try {
    name = decodeURI(name);
  } catch {
    // then it is not written like that
  }
  return [...files.values()].find((f) => !f.removedBy && f.name === name);
}

/**
 * A Markdown document of the session. It can show pictures from the session's files, and none from
 * other sites, for the same reason as above.
 */
export function Document({ text }: { text: string }) {
  const { files, details } = useSession();
  return (
    <div className="agent-text document">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ src, alt }) => {
            const file = findFile(files, String(src ?? ""));
            if (!file || lookOf(file.name, file.isText) !== "image")
              return <>[image: {alt}]</>;
            const { version } = newest(file);
            const url = contentUrl(details.id, file.id, {
              version,
              show: true,
            });
            return <img src={url} alt={alt} />;
          },
          a: ({ href = "", children }) => {
            const file = findFile(files, href);
            if (file) {
              const view = { name: "file", id: file.id } as const;
              return (
                <a {...follow(sessionPath(details.id, view))}>{children}</a>
              );
            }
            // A place in this document. Its headings have no addresses, so there is nowhere to go.
            if (!/^[a-z]+:/i.test(href)) return <>{children}</>;
            return (
              <a href={href} title={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
          // The page has two levels of headings above these.
          ...Object.fromEntries(
            ["h1", "h2", "h3", "h4", "h5", "h6"].map((h, i) => [
              h,
              ({ children }: { children?: React.ReactNode }) => (
                <div
                  className={`heading-${i + 1}`}
                  role="heading"
                  aria-level={i + 3}
                >
                  {children}
                </div>
              ),
            ]),
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
