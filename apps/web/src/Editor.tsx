import { useEffect, useRef } from "react";
import { defaultKeymap, indentLess, insertTab } from "@codemirror/commands";
import { EditorState, StateEffect } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  keymap,
  placeholder,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import { placeOf, type LiveText } from "./livetext.ts";
import { hueOf } from "./ui.tsx";

/** Something changed about where others are. */
const cursorsMoved = StateEffect.define<null>();

class CursorWidget extends WidgetType {
  name: string;
  constructor(name: string) {
    super();
    this.name = name;
  }
  override eq(other: CursorWidget) {
    return other.name === this.name;
  }
  toDOM() {
    const caret = document.createElement("span");
    caret.className = `other-caret hue-${hueOf(this.name)}`;
    const label = caret.appendChild(document.createElement("span"));
    label.textContent = this.name;
    caret.setAttribute("aria-hidden", "true");
    return caret;
  }
  override ignoreEvent() {
    return true;
  }
}

/** Shows where the others are. The library's own way needs styles that Buildmoot's pages do not allow. */
const otherCursors = (live: LiveText, nameOf: (id: string) => string) =>
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.read(view.state);
      }
      update({ docChanged, transactions, state }: ViewUpdate) {
        const isNews = transactions.some((t) =>
          t.effects.some((e) => e.is(cursorsMoved)),
        );
        if (docChanged || isNews) this.decorations = this.read(state);
      }
      read({ doc }: EditorState): DecorationSet {
        const marks = [...live.others.values()].flatMap((cursor) => {
          const place = placeOf(live, cursor.range);
          if (!place) return [];
          const at = (n: number) => Math.min(n, doc.length);
          const [anchor, head] = [at(place.anchor), at(place.head)];
          const name = nameOf(cursor.personId);
          const widget = new CursorWidget(name);
          const caret = Decoration.widget({ widget, side: 1 }).range(head);
          const [from, to] = [Math.min(anchor, head), Math.max(anchor, head)];
          const selected = Decoration.mark({
            class: `other-selection hue-${hueOf(name)}`,
          });
          return from < to ? [selected.range(from, to), caret] : [caret];
        });
        return Decoration.set(marks, true);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );

const HUES = [215, 160, 20, 280, 340, 45];
const theme = EditorView.theme({
  "&": { color: "var(--ink)", fontSize: "0.875rem" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.7" },
  ".cm-content": { padding: "0.75rem 0", caretColor: "var(--ink)" },
  ".cm-line": { padding: "0 1rem" },
  ".cm-placeholder": { color: "var(--quiet)" },
  ".other-caret": {
    position: "relative",
    borderInlineStart: "2px solid hsl(var(--h) 60% 50%)",
    marginInline: "-1px",
  },
  ".other-caret > span": {
    ...{ position: "absolute", bottom: "100%", insetInlineStart: "-2px" },
    ...{ padding: "0 0.25rem", borderRadius: "3px 3px 3px 0" },
    ...{ background: "hsl(var(--h) 60% 35%)", color: "#fff" },
    ...{ font: "500 0.6875rem/1.4 system-ui, sans-serif", zIndex: "1" },
    ...{ whiteSpace: "nowrap", pointerEvents: "none", userSelect: "none" },
  },
  ".other-selection": { background: "hsl(var(--h) 60% 50% / 0.25)" },
  ...Object.fromEntries(HUES.map((h, i) => [`.hue-${i}`, { "--h": `${h}` }])),
});

interface EditorProps {
  live: LiveText;
  label: string;
  nameOf: (id: string) => string;
  /** Hears which part of the text is selected. */
  onSelect: (text: string) => void;
  /** Where to tell the editor that others moved. */
  onMoved: (listener: () => void) => () => void;
  isReadOnly: boolean;
}

/** Where people write a text together. */
export function Editor(props: EditorProps) {
  const { live, label, nameOf, onSelect, onMoved, isReadOnly } = props;
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef({ nameOf, onSelect });
  latest.current = { nameOf, onSelect };
  useEffect(() => {
    // In here the editor adds its styles in a way that the page's security rules allow.
    const root =
      box.current!.shadowRoot ?? box.current!.attachShadow({ mode: "open" });
    const report = ({ state, selectionSet, focusChanged }: ViewUpdate) => {
      if (!selectionSet && !focusChanged) return;
      const { anchor, head, from, to } = state.selection.main;
      live.setCursor(anchor, head);
      if (selectionSet) latest.current.onSelect(state.sliceDoc(from, to));
    };
    const view = new EditorView({
      ...{ parent: root, root },
      state: EditorState.create({
        doc: live.text.toString(),
        extensions: [
          keymap.of([
            ...yUndoManagerKeymap,
            { key: "Tab", run: insertTab, shift: indentLess },
            // Lets people who use only the keyboard leave the text with Tab.
            {
              key: "Escape",
              run: ({ contentDOM }) => (contentDOM.blur(), true),
            },
            ...defaultKeymap,
          ]),
          yCollab(live.text, null),
          otherCursors(live, (id) => latest.current.nameOf(id)),
          EditorState.readOnly.of(isReadOnly),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            ...{ "aria-label": label, spellcheck: "true" },
          }),
          EditorView.updateListener.of(report),
          placeholder(
            isReadOnly
              ? "This document is empty."
              : "Write here. Others see it at once.",
          ),
          theme,
        ],
      }),
    });
    const quiet = onMoved(() =>
      view.dispatch({ effects: cursorsMoved.of(null) }),
    );
    return () => {
      quiet();
      view.destroy();
    };
  }, [live, isReadOnly]);
  return <div className="editor" ref={box} />;
}
