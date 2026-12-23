import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { applySuggestion, keyContext, suggest, type KeyContext, type QueryKind, type Suggestion } from "./complete";

interface Props {
  label: string;
  kind: QueryKind;
  value: string;
  onChange: (v: string) => void;
  onRun: () => void;
  /** Field paths to suggest; null while they load. */
  fields: string[] | null;
  /** Asks for the fields the first time the box is used. */
  onWantFields: () => void;
  flex: string;
  placeholder?: string;
}

/** A query box (FILTER / PROJECT / SORT) that suggests field names and operators as you type a key. */
export function QueryInput({ label, kind, value, onChange, onRun, fields, onWantFields, flex, placeholder = "" }: Props) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [ctx, setCtx] = useState<KeyContext | null>(null);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [active, setActive] = useState(0);
  const pendingCursor = useRef<number | null>(null);

  const open = ctx !== null && (items.length > 0 || fields === null);

  const refresh = (text: string, cursor: number, force = false) => {
    const c = keyContext(text, cursor);
    // Only open on a typed key prefix, or on ⌃Space.
    if (!c || (!force && !c.prefix && !c.quote)) {
      setCtx(null);
      return;
    }
    setCtx(c);
    setItems(suggest(fields ?? [], c, kind));
    setActive(0);
  };
  const close = () => setCtx(null);

  // Fields arriving while the list is open.
  useEffect(() => {
    if (ctx) setItems(suggest(fields ?? [], ctx, kind));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fields]);

  useLayoutEffect(() => {
    const at = pendingCursor.current;
    if (at === null || !input.current) return;
    pendingCursor.current = null;
    input.current.setSelectionRange(at, at);
  });

  const pick = (s: Suggestion) => {
    if (!ctx) return;
    const next = applySuggestion(value, ctx, s);
    pendingCursor.current = next.cursor;
    onChange(next.text);
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === " " && e.ctrlKey) {
      e.preventDefault();
      onWantFields();
      refresh(value, e.currentTarget.selectionStart ?? value.length, true);
      return;
    }
    if (open && items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setActive((a) => (a + d + items.length) % items.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(items[Math.min(active, items.length - 1)]);
        return;
      }
    }
    if (open && e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "Enter") onRun();
  };

  const activeItem = open && items.length ? `${listId}-${Math.min(active, items.length - 1)}` : undefined;

  return (
    <label className="row input query-input" style={{ flex, height: 32, gap: 10 }}>
      <span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--muted)", letterSpacing: "0.04em" }}>{label}</span>
      <input
        ref={input}
        className="mono"
        aria-label={label}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={activeItem}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        onFocus={(e) => {
          onWantFields();
          // Clicking into "{}" puts the cursor between the braces, ready for a key.
          const el = e.currentTarget;
          if (el.value.trim() === "{}") requestAnimationFrame(() => el.setSelectionRange(el.value.indexOf("{") + 1, el.value.indexOf("{") + 1));
        }}
        onChange={(e) => {
          onChange(e.target.value);
          refresh(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onKeyDown={onKeyDown}
        onBlur={close}
        onClick={close}
        style={{ flex: 1, minWidth: 0, border: 0, background: "transparent", outline: "none", fontSize: 12 }}
      />
      {open && (
        <div className="suggest" id={listId} role="listbox" aria-label={`${label} suggestions`}>
          {items.map((s, i) => (
            <div
              key={s.label}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={`suggest-item ${i === active ? "on" : ""}`}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <span className="mono suggest-label">
                <Label text={s.label} prefix={ctx?.prefix ?? ""} />
              </span>
              <span className="suggest-detail">{s.kind === "operator" ? s.detail : s.label.includes(".") ? "nested" : "field"}</span>
            </div>
          ))}
          {fields === null && <div className="suggest-note">Loading fields…</div>}
          {fields !== null && (
            <div className="suggest-note">
              <kbd>↑</kbd> <kbd>↓</kbd> choose · <kbd>Tab</kbd> insert · <kbd>Esc</kbd> close
            </div>
          )}
        </div>
      )}
    </label>
  );
}

/** The label with the typed part in bold (wherever it matched). */
function Label({ text, prefix }: { text: string; prefix: string }) {
  const at = prefix ? text.toLowerCase().indexOf(prefix.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <b>{text.slice(at, at + prefix.length)}</b>
      {text.slice(at + prefix.length)}
    </>
  );
}
