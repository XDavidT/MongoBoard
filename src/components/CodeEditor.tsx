import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { openSearchPanel } from "@codemirror/search";

interface Props {
  value: string;
  onChange: (value: string) => void;
  /** ⌘S inside the editor. */
  onSave?: () => void;
  ariaLabel: string;
}

// Colours come from the app's CSS variables, so light/dark follows macOS.
const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "12px", backgroundColor: "var(--input)", color: "var(--text)" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.6" },
  ".cm-content": { caretColor: "var(--text)" },
  "&.cm-focused": { outline: "none" },
  ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--muted)", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 7%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--accent) 12%, transparent)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "color-mix(in srgb, var(--accent) 30%, transparent) !important",
  },
  ".cm-searchMatch": { backgroundColor: "var(--warn-soft)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--t-bool)", color: "var(--bg)" },
  ".cm-panels": { backgroundColor: "var(--panel-2)", color: "var(--text)", borderTop: "1px solid var(--border)" },
  ".cm-panels input, .cm-panels button": { fontSize: "12px" },
  ".cm-tooltip": { backgroundColor: "var(--bg)", border: "1px solid var(--border)" },
});

/**
 * CodeMirror editor for shell-syntax documents. Renders only the visible lines, so
 * very large documents stay responsive (a plain <textarea> can freeze in WKWebView).
 */
export function CodeEditor({ value, onChange, onSave, ariaLabel }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const callbacks = useRef({ onChange, onSave });
  callbacks.current = { onChange, onSave };

  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          keymap.of([
            {
              key: "Mod-s",
              preventDefault: true,
              run: () => {
                callbacks.current.onSave?.();
                return true;
              },
            },
          ]),
          basicSetup,
          javascript(),
          EditorView.lineWrapping,
          theme,
          EditorView.contentAttributes.of({ "aria-label": ariaLabel, autocorrect: "off", autocapitalize: "off", spellcheck: "false" }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) callbacks.current.onChange(u.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = v;
    v.focus();
    return () => {
      v.destroy();
      view.current = null;
    };
    // The editor owns its text after creation; outside updates go through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Replace the text when the parent changes it (e.g. "Format").
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== value) {
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
    }
  }, [value]);

  // ⌘F from the menu bar: search inside the editor when it has focus.
  useEffect(() => {
    const un = listen<string>("menu", (e) => {
      const v = view.current;
      if (e.payload === "find" && v?.hasFocus) openSearchPanel(v);
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  return <div ref={host} className="code-editor" />;
}

/** True when keyboard focus is inside a CodeMirror editor (so ⌘F belongs to it). */
export function editorHasFocus(): boolean {
  return !!document.activeElement?.closest(".cm-editor");
}
