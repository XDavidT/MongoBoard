import { describe, expect, it } from "vitest";
import { applySuggestion, keyContext, mergeFields, pagePaths, suggest } from "./complete";
import type { TreeNode } from "../api";

/** Text with `|` as the cursor. */
const at = (s: string) => ({ text: s.replace("|", ""), cursor: s.indexOf("|") });
const ctxOf = (s: string) => {
  const { text, cursor } = at(s);
  return keyContext(text, cursor);
};
const pickIn = (s: string, label: string, fields: string[] = [label], kind: "filter" | "project" | "sort" = "filter") => {
  const { text, cursor } = at(s);
  const ctx = keyContext(text, cursor)!;
  const item = suggest(fields, ctx, kind).find((x) => x.label === label)!;
  const r = applySuggestion(text, ctx, item);
  return r.text.slice(0, r.cursor) + "|" + r.text.slice(r.cursor);
};

const users = ["_id", "email", "name", "address", "address.city", "address.zip", "createdAt", "emailVerified"];

describe("keyContext", () => {
  it("finds a key after { and ,", () => {
    expect(ctxOf("{ em|}")).toMatchObject({ prefix: "em", level: "doc", quote: null, wrap: false });
    expect(ctxOf('{ name: "x", em|')).toMatchObject({ prefix: "em" });
    expect(ctxOf("{|}")).toMatchObject({ prefix: "" });
  });
  it("is null on values", () => {
    expect(ctxOf("{ email: ab|")).toBeNull();
    expect(ctxOf('{ email: "ab|" }')).toBeNull();
    expect(ctxOf("{ tags: [ab|] }")).toBeNull();
    expect(ctxOf("{ name: /ab|/ }")).toBeNull();
    expect(ctxOf("{}|")).toBeNull();
  });
  it("handles quoted keys", () => {
    expect(ctxOf('{ "addr|" }')).toMatchObject({ prefix: "addr", quote: '"', from: 2 });
    expect(ctxOf("{ 'addr|' }")).toMatchObject({ quote: "'" });
  });
  it("knows when it is inside a field's operator object", () => {
    expect(ctxOf("{ age: { $g| } }")).toMatchObject({ prefix: "$g", level: "field" });
    expect(ctxOf("{ $or: [{ em| }] }")).toMatchObject({ level: "doc" });
  });
  it("wraps when there are no braces yet", () => {
    expect(ctxOf("em|")).toMatchObject({ prefix: "em", wrap: true });
  });
});

describe("suggest", () => {
  it("puts root fields that start with the prefix first", () => {
    const labels = suggest(users, ctxOf("{ em|")!, "filter").map((s) => s.label);
    expect(labels).toEqual(["email", "emailVerified"]);
  });
  it("matches nested segments and then any part", () => {
    expect(suggest(users, ctxOf("{ ci|")!, "filter").map((s) => s.label)).toEqual(["address.city"]);
    expect(suggest(users, ctxOf("{ addr|")!, "filter").map((s) => s.label)).toEqual(["address", "address.city", "address.zip"]);
    expect(suggest(users, ctxOf("{ ail|")!, "filter").map((s) => s.label)).toEqual(["email", "emailVerified"]);
  });
  it("offers operators for $ in a filter only", () => {
    expect(suggest(users, ctxOf("{ $o|")!, "filter").map((s) => s.label)).toEqual(["$or"]);
    expect(suggest(users, ctxOf("{ age: { $gt| } }")!, "filter").map((s) => s.label)).toEqual(["$gt", "$gte"]);
    expect(suggest(users, ctxOf("{ $o|")!, "sort")).toEqual([]);
  });
  it("is case-insensitive", () => {
    expect(suggest(users, ctxOf("{ CREA|")!, "filter").map((s) => s.label)).toEqual(["createdAt"]);
  });
});

describe("applySuggestion", () => {
  it("inserts the key and a colon", () => {
    expect(pickIn("{ em| }", "email")).toBe("{ email: | }");
    expect(pickIn("{em|}", "email")).toBe("{ email: | }");
    expect(pickIn('{ name: "x",em| }', "email")).toBe('{ name: "x", email: | }');
  });
  it("replaces the whole word under the cursor", () => {
    expect(pickIn("{ em|ail }", "email")).toBe("{ email: | }");
  });
  it("quotes dotted paths, and keeps the user's quote", () => {
    expect(pickIn("{ ci| }", "address.city", users)).toBe('{ "address.city": | }');
    expect(pickIn("{ 'addr|' }", "address.city", users)).toBe("{ 'address.city': | }");
  });
  it("reuses a colon that is already there", () => {
    expect(pickIn('{ em|: "a" }', "email")).toBe('{ email: |"a" }');
  });
  it("adds braces when there are none", () => {
    expect(pickIn("em|", "email")).toBe("{ email: | }");
  });
  it("puts the cursor inside operator snippets", () => {
    expect(pickIn("{ age: { $i| } }", "$in", [])).toBe("{ age: { $in: [|] } }");
    expect(pickIn("{ $o| }", "$or", [])).toBe("{ $or: [{ | }] }");
  });
  it("works in sort and project boxes", () => {
    expect(pickIn("{ crea|", "createdAt", users, "sort")).toBe("{ createdAt: |");
  });
});

describe("pagePaths / mergeFields", () => {
  const node = (key: string, typeName: string, children?: TreeNode[]): TreeNode => ({ key, typeName, value: "", children });
  const doc = node("", "Object", [
    node("_id", "ObjectId"),
    node("profile", "Object", [node("email", "String")]),
    node("stops", "Array", [node("0", "Object", [node("zip", "String")]), node("1", "String")]),
  ]);
  it("collects dot paths without array indexes", () => {
    expect(pagePaths([{ tree: doc }])).toEqual(["_id", "profile", "profile.email", "stops", "stops.zip"]);
  });
  it("keeps sampled fields first", () => {
    expect(mergeFields(["_id", "email"], ["_id", "phone", "email"])).toEqual(["_id", "email", "phone"]);
  });
});
