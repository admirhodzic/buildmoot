import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { Icon, type IconName } from "./icons.tsx";
import type { Stage } from "./tasks.ts";

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** The first line of a longer text. */
export const firstLine = (text: string) => text.trim().split("\n")[0]!;

/** What people call a session. A chat has no goal, so it has no name before its first message. */
export const nameOfSession = (text: string) => firstLine(text) || "New chat";

/** One of six colours that always goes with the same name. */
export const hueOf = (name: string) =>
  [...name].reduce((sum, c) => (sum * 31 + c.codePointAt(0)!) % 997, 7) % 6;

/** Decoration beside a name that is written out, so screen readers skip it. */
export const Avatar = ({
  name,
  isAgent = false,
}: {
  name: string;
  isAgent?: boolean;
}) => (
  <span
    className={isAgent ? "avatar agent" : "avatar"}
    data-hue={hueOf(name)}
    aria-hidden="true"
  >
    {/* Claude and Codex begin with the same letter, so agents get the third one too. */}
    {isAgent ? name[0] + (name[2] ?? "") : name.slice(0, 2)}
  </span>
);

export type Tone = "quiet" | "busy" | "ask" | "good" | "bad";
export const Pill = ({
  tone = "quiet",
  children,
}: {
  tone?: Tone;
  children: ReactNode;
}) => (
  <span className="pill" data-tone={tone}>
    {children}
  </span>
);

const STAGES: Record<Stage, [string, Tone]> = {
  draft: ["Draft", "quiet"],
  todo: ["To do", "quiet"],
  scheduled: ["Scheduled", "quiet"],
  queued: ["In line", "busy"],
  working: ["Working", "busy"],
  stopped: ["Stopped", "quiet"],
  failed: ["Failed", "bad"],
  review: ["Needs review", "ask"],
  asks: ["Has a question", "ask"],
  approved: ["Approved", "busy"],
  merging: ["Merging", "busy"],
  conflict: ["Conflict", "bad"],
  checks: ["Checks failed", "bad"],
  problem: ["Not merged", "bad"],
  done: ["Merged", "good"],
};
interface StagePillProps {
  stage: Stage;
  /** Whether it is about code. Documents are not merged. */
  isCode: boolean;
}
export const StagePill = ({ stage, isCode }: StagePillProps) => (
  <Pill tone={STAGES[stage][1]}>
    {stage === "done" && !isCode ? "Done" : STAGES[stage][0]}
  </Pill>
);

export function Time({ at }: { at: string }) {
  const date = new Date(at);
  const isToday = date.toDateString() === new Date().toDateString();
  return (
    <time dateTime={at} title={date.toLocaleString()}>
      {date.toLocaleString([], {
        ...(isToday ? {} : { day: "numeric", month: "short" }),
        hour: "2-digit",
        minute: "2-digit",
      })}
    </time>
  );
}

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
/** Such as "3 hours ago". */
export function ago(at: string): string {
  const minutes = Math.round((Date.parse(at) - Date.now()) / 60_000);
  if (minutes > -1) return "just now";
  if (minutes > -60) return relative.format(minutes, "minute");
  if (minutes > -60 * 24)
    return relative.format(Math.round(minutes / 60), "hour");
  if (minutes > -60 * 24 * 30)
    return relative.format(Math.round(minutes / 60 / 24), "day");
  return new Date(at).toLocaleDateString([], { dateStyle: "medium" });
}

export const duration = (seconds: number) =>
  seconds < 60
    ? `${seconds} s`
    : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;

interface ActionProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "onClick"
> {
  icon?: IconName;
  look?: "primary" | "plain" | "danger" | "ghost";
  /** While this is under way the button cannot be pressed again. */
  onClick?: () => unknown;
}

export function Action(props: ActionProps) {
  const { icon, look = "plain", onClick, disabled, children, ...rest } = props;
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      {...rest}
      className={`button ${look} ${children ? "" : "only-icon"}`}
      disabled={disabled || busy}
      onClick={
        onClick &&
        (async () => {
          setBusy(true);
          try {
            await onClick();
          } finally {
            setBusy(false);
          }
        })
      }
    >
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

/** A button that shows more buttons. */
export function Menu({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDetailsElement>(null);
  const close = () => box.current?.removeAttribute("open");
  useEffect(() => {
    const leave = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) close();
    };
    addEventListener("pointerdown", leave);
    addEventListener("focusin", leave);
    return () => {
      removeEventListener("pointerdown", leave);
      removeEventListener("focusin", leave);
    };
  }, []);
  return (
    <details
      ref={box}
      className="menu"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        close();
        box.current?.querySelector("summary")?.focus();
      }}
    >
      <summary className="button ghost only-icon" aria-label={label}>
        <Icon name="more" />
      </summary>
      <div onClick={close}>{children}</div>
    </details>
  );
}

/** Long text, cut after a few lines until someone wants all of it. */
export function LongText({ text }: { text: string }) {
  const [isOpen, setOpen] = useState(false);
  const isLong = text.length > 600 || text.split("\n").length > 8;
  return (
    <>
      <p className={isLong && !isOpen ? "text cut" : "text"}>{text}</p>
      {isLong && (
        <button className="link" onClick={() => setOpen(!isOpen)}>
          {isOpen ? "Show less" : "Show all"}
        </button>
      )}
    </>
  );
}

interface Question {
  title: string;
  text?: string;
  /** What the button says that does it. */
  action: string;
}
type Asked = Question & { answer: (yes: boolean) => void };
let ask: ((question: Asked) => void) | undefined;

/** Resolves to whether the person wants it. */
export const confirmed = (question: Question) =>
  new Promise<boolean>((answer) => ask?.({ ...question, answer }));

/** Has to be on the page once, for `confirmed`. */
export function Confirmation() {
  const [asked, setAsked] = useState<Asked[]>([]);
  useEffect(() => {
    ask = (question) => setAsked((all) => [...all, question]);
    return () => void (ask = undefined);
  }, []);
  const question = asked[0];
  return (
    question && (
      <QuestionDialog
        key={question.title}
        question={question}
        onAnswer={(yes) => {
          question.answer(yes);
          setAsked((all) => all.filter((q) => q !== question));
        }}
      />
    )
  );
}

interface QuestionDialogProps {
  question: Question;
  onAnswer: (yes: boolean) => void;
}
/** Answers with its buttons, because a page in the background hears late that a dialog has closed. */
function QuestionDialog({ question, onAnswer }: QuestionDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  const finish = (yes: boolean) => {
    dialog.current?.close(); // gives the focus back
    onAnswer(yes);
  };
  return (
    <dialog
      ref={dialog}
      aria-labelledby="question"
      onCancel={(e) => {
        e.preventDefault();
        finish(false);
      }}
    >
      <div className="stack">
        <h2 id="question">{question.title}</h2>
        {question.text && <p>{question.text}</p>}
        <div className="buttons end">
          <button
            className="button plain"
            autoFocus
            onClick={() => finish(false)}
          >
            Cancel
          </button>
          <button className="button danger" onClick={() => finish(true)}>
            {question.action}
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [query]);
  return matches;
}

/** Opens the navigation on a small screen. */
export const MenuContext = createContext<() => void>(() => {});

/** The top of every page. On a small screen it has a button that opens the navigation. */
export function PageHeader({ children }: { children: ReactNode }) {
  const open = useContext(MenuContext);
  return (
    <header className="page-header">
      <button
        className="button ghost only-icon opens-navigation"
        aria-label="Open the navigation"
        onClick={open}
      >
        <Icon name="menu" />
      </button>
      {children}
    </header>
  );
}
