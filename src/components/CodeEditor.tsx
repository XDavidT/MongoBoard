import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { openSearchPanel, search, SearchQuery, setSearchQuery } from "@codemirror/search";

interface Props {
  value: string;
  onChange: (value: string) => void;
  /** ⌘S inside the editor. */
  onSave?: () => void;
  ariaLabel: string;
  /** Gives the parent an `openSearch(text?)` function (for a Search button). */
  onReady?: (api: { openSearch: (text?: string) => void }) => void;
  /** Open the search panel right away with this text (e.g. the results search). */
  initialSearch?: string;
}

function openSearch(v: EditorView, text?: string) {
  if (text) v.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: text, caseSensitive: false })) });
  openSearchPanel(v);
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
  ".cm-panel.cm-search": { padding: "6px 8px", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px" },
  ".cm-panel.cm-search input.cm-textfield": {
    background: "var(--input)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: "5px", padding: "3px 6px",
  },
  ".cm-panel.cm-search button.cm-button": {
    backgroundImage: "none", background: "var(--hover)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: "5px", padding: "2px 8px",
  },
  ".cm-panel.cm-search label": { fontSize: "11.5px", color: "var(--text-2)" },
  ".cm-tooltip": { backgroundColor: "var(--bg)", border: "1px solid var(--border)" },
});

/**
 * CodeMirror editor for shell-syntax documents. Renders only the visible lines, so
 * very large documents stay responsive (a plain <textarea> can freeze in WKWebView).
 */
export function CodeEditor({ value, onChange, onSave, ariaLabel, onReady, initialSearch }: Props) {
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
          search({ top: true }),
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
    onReady?.({ openSearch: (text?: string) => view.current && openSearch(view.current, text) });
    if (initialSearch) openSearch(v, initialSearch);
    else v.focus();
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
      // While the editor is on screen, ⌘F searches the document being edited.
      if (e.payload === "find" && v && host.current?.offsetParent) openSearch(v);
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  return <div ref={host} className="code-editor" />;
}

/** True when a visible document editor is open (⌘F then belongs to it). */
export function editorIsOpen(): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>(".code-editor")).some((el) => el.offsetParent !== null);
}
