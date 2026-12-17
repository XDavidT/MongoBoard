import { useId } from "react";
import type { Lookup } from "../api";
import { Close, Link } from "./Icons";

interface Props {
  lookups: Lookup[];
  onChange: (next: Lookup[]) => void;
  /** Collections in this database, for the "from" box. */
  collections: string[];
  /** Fields of the collection being queried. */
  localFields: string[];
  /** Fields of each joined collection, loaded on demand. */
  foreignFields: Record<string, string[]>;
  onRun: () => void;
  onCopyPipeline: () => void;
}

export const emptyLookup = (): Lookup => ({ from: "", localField: "", foreignField: "_id", as: "", firstOnly: false });

/** Guess the local field that points at `from`: drivers → driverId, driver_id, driver.id, driver._id. */
export function guessLocalField(from: string, fields: string[]): string {
  const name = from.trim();
  if (!name) return "";
  const singular = name.endsWith("ies") ? `${name.slice(0, -3)}y` : name.endsWith("s") ? name.slice(0, -1) : name;
  const lower = new Map(fields.map((f) => [f.toLowerCase(), f]));
  for (const stem of [singular, name]) {
    for (const suffix of ["Id", "_id", ".id", "._id", "Ids", "_ids"]) {
      const hit = lower.get(`${stem}${suffix}`.toLowerCase());
      if (hit) return hit;
    }
  }
  return "";
}

/** The LOOKUP rows under the query bar: join another collection into each result document. */
export function LookupBar({ lookups, onChange, collections, localFields, foreignFields, onRun, onCopyPipeline }: Props) {
  const uid = useId();
  const set = (i: number, patch: Partial<Lookup>) => onChange(lookups.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const enter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") onRun();
  };

  return (
    <div className="col" style={{ gap: 8 }}>
      <datalist id={`${uid}-colls`}>
        {collections.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      <datalist id={`${uid}-local`}>
        {localFields.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
      {lookups.map((l, i) => {
        const foreign = foreignFields[l.from.trim()] ?? [];
        const box = (label: string, value: string, onValue: (v: string) => void, flex: string, list?: string, placeholder = "") => (
          <label className="row input" style={{ flex }}>
            <span className="lookup-word">{label}</span>
            <input
              className="mono"
              aria-label={`Lookup ${i + 1} ${label}`}
              value={value}
              placeholder={placeholder}
              list={list}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => onValue(e.target.value)}
              onKeyDown={enter}
            />
          </label>
        );
        return (
          <div key={i} className="row lookup-row" role="group" aria-label={`Lookup ${i + 1}`}>
            <span className="lookup-chip" title="Join documents from another collection ($lookup)">
              <Link size={11} /> LOOKUP
            </span>
            {box(
              "from",
              l.from,
              (from) => {
                const patch: Partial<Lookup> = { from };
                if (!l.localField || l.localField === guessLocalField(l.from, localFields)) {
                  patch.localField = guessLocalField(from, localFields);
                }
                set(i, patch);
              },
              "1 1 170px",
              `${uid}-colls`,
              "collection",
            )}
            {box("where", l.localField, (localField) => set(i, { localField }), "1 1 170px", `${uid}-local`, "local field")}
            <span className="lookup-word">=</span>
            <datalist id={`${uid}-f${i}`}>
              {foreign.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
            {box(
              l.from.trim() ? `${l.from.trim()}.` : "field",
              l.foreignField,
              (foreignField) => set(i, { foreignField }),
              "1 1 150px",
              `${uid}-f${i}`,
              "_id",
            )}
            {box("as", l.as, (as) => set(i, { as }), "1 1 120px", undefined, l.from.trim() || "field")}
            <label className="check" style={{ fontSize: 12, gap: 6, flex: "none" }} title="Keep only the first match, as an object instead of an array">
              <input type="checkbox" checked={l.firstOnly} onChange={(e) => set(i, { firstOnly: e.target.checked })} />
              First match only
            </label>
            <button className="btn ghost icon-btn" aria-label={`Remove lookup ${i + 1}`} onClick={() => onChange(lookups.filter((_, k) => k !== i))}>
              <Close size={12} />
            </button>
          </div>
        );
      })}
      <div className="row" style={{ gap: 8 }}>
        <span className="muted" style={{ fontSize: 11.5 }}>
          Filter, sort and limit apply to this collection, then each page is joined. Project applies after the join.
        </span>
        <span className="spacer" />
        <button className="btn ghost" style={{ height: 26, fontSize: 12 }} onClick={onCopyPipeline}>
          Copy as aggregation
        </button>
      </div>
    </div>
  );
}
