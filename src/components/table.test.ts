import { describe, expect, it } from "vitest";
import type { ResultDoc, TreeNode } from "../api";
import { cellNode, cellValue, colId, defaultWidth, tableColumns } from "./table";
import { guessLocalField } from "./LookupBar";

const s = (key: string, value: string, typeName = "String"): TreeNode => ({ key, typeName, value });
const obj = (key: string, children: TreeNode[]): TreeNode => ({ key, typeName: "Object", value: `{ ${children.length} fields }`, children });
const arr = (key: string, children: TreeNode[]): TreeNode => ({ key, typeName: "Array", value: `[ ${children.length} elements ]`, children });
const doc = (i: number, children: TreeNode[]): ResultDoc => ({
  id: null,
  shell: "",
  shellWithoutId: "",
  tree: { key: `(${i})`, typeName: "Document", value: "", children },
});

const docs = [
  doc(1, [s("orderNo", "A-1"), s("_id", "1", "Int32"), obj("driver", [s("id", "d1"), s("name", "Maya")]), arr("stops", [obj("[0]", [s("zip", "M5V")])])]),
  doc(2, [s("_id", "2", "Int32"), s("orderNo", "A-2"), s("driver", "unassigned"), s("note", "leave at door")]),
  doc(3, [s("_id", "3", "Int32"), obj("driver", [s("id", "d2"), obj("vehicle", [s("plate", "P-1")])]), obj("empty", [])]),
];

describe("tableColumns", () => {
  it("lets an opened object with no other values close from its first sub-column", () => {
    const only = [docs[0], docs[2]];
    const open = new Set([colId(["driver"]), colId(["driver", "vehicle"])]);
    const cols = tableColumns(only, open);
    const id = cols.find((c) => c.label === "driver.id")!;
    const plate = cols.find((c) => c.label === "driver.vehicle.plate")!;
    expect(id.closes).toBe(colId(["driver"]));
    expect(plate.closes).toBe(colId(["driver", "vehicle"]));
    expect(cols.filter((c) => c.closes).length).toBe(2);
    // With a "(other)" column the opened field closes from there instead.
    expect(tableColumns(docs, new Set([colId(["driver"])])).some((c) => c.closes)).toBe(false);
  });

  it("lists top-level fields in first-seen order with _id first", () => {
    expect(tableColumns(docs, new Set()).map((c) => c.label)).toEqual(["_id", "orderNo", "driver", "stops", "note", "empty"]);
  });

  it("marks object fields as expandable, but not arrays or empty objects", () => {
    const cols = tableColumns(docs, new Set());
    const by = (l: string) => cols.find((c) => c.label === l)!;
    expect(by("driver").expandable).toBe(true);
    expect(by("stops").expandable).toBe(false);
    expect(by("empty").expandable).toBe(false);
    expect(by("orderNo").expandable).toBe(false);
  });

  it("opens an object into sub-columns and keeps a column for values that aren't objects", () => {
    const cols = tableColumns(docs, new Set([colId(["driver"])]));
    expect(cols.map((c) => c.label)).toEqual(["_id", "orderNo", "driver", "driver.id", "driver.name", "driver.vehicle", "stops", "note", "empty"]);
    const rest = cols[2];
    expect(rest.rest).toBe(true);
    expect(cellValue(docs[1].tree, rest)?.value).toBe("unassigned");
    expect(cellValue(docs[0].tree, rest)).toBeUndefined();
    expect(cellValue(docs[2].tree, cols[3])?.value).toBe("d2");
    expect(cellValue(docs[1].tree, cols[3])).toBeUndefined();
  });

  it("opens nested objects one level at a time", () => {
    const cols = tableColumns(docs, new Set([colId(["driver"]), colId(["driver", "vehicle"])]));
    expect(cols.map((c) => c.label)).toContain("driver.vehicle.plate");
    expect(cols.map((c) => c.label)).not.toContain("driver.vehicle");
    // Opening a child alone does nothing while its parent is closed.
    expect(tableColumns(docs, new Set([colId(["driver", "vehicle"])])).map((c) => c.label)).toContain("driver");
  });

  it("keeps field names that contain dots apart from nested paths", () => {
    const dotted = [doc(1, [s("a.b", "flat"), obj("a", [s("b", "nested")])])];
    const cols = tableColumns(dotted, new Set([colId(["a"])]));
    expect(cols.map((c) => c.id)).toEqual([colId(["a.b"]), colId(["a", "b"])]);
    expect(cellValue(dotted[0].tree, cols[0])?.value).toBe("flat");
    expect(cellValue(dotted[0].tree, cols[1])?.value).toBe("nested");
  });

  it("handles an empty page", () => {
    expect(tableColumns([], new Set())).toEqual([]);
  });
});

describe("cellNode", () => {
  it("does not look inside arrays by field name", () => {
    expect(cellNode(docs[0].tree, ["stops", "zip"])).toBeUndefined();
    expect(cellNode(docs[0].tree, ["driver", "name"])?.value).toBe("Maya");
    expect(cellNode(docs[1].tree, ["driver", "id"])).toBeUndefined();
  });
});

describe("defaultWidth", () => {
  it("fits short and long values within limits", () => {
    const cols = tableColumns(docs, new Set());
    expect(defaultWidth(docs, cols[0])).toBe(230);
    const note = cols.find((c) => c.label === "note")!;
    expect(defaultWidth(docs, note)).toBeGreaterThanOrEqual(90);
    expect(defaultWidth(docs, note)).toBeLessThanOrEqual(320);
  });
});

describe("guessLocalField", () => {
  const fields = ["_id", "orderNo", "driver", "driver.id", "tenantId", "categoryIds"];
  it("finds the field that points at the joined collection", () => {
    expect(guessLocalField("drivers", fields)).toBe("driver.id");
    expect(guessLocalField("tenants", fields)).toBe("tenantId");
    expect(guessLocalField("categories", fields)).toBe("categoryIds");
  });
  it("returns nothing when no field fits", () => {
    expect(guessLocalField("zip_timezones", fields)).toBe("");
    expect(guessLocalField("", fields)).toBe("");
  });
});
