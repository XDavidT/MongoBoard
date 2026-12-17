// Demo backend with sample data. Only bundled when built with VITE_DEMO=1
// (used to take README screenshots without a live database).
import docs from "./docs.json";
import type { ProfileView } from "../api";

const now = Date.now();
const base = {
  authSource: "", authMechanism: "", awsProfile: "", confirmProdWrites: true, defaultDatabase: "deliveries", hasPassword: true,
};

const profiles: ProfileView[] = [
  { ...base, id: "p1", name: "prod-us-east", uri: "mongodb+srv://cluster0.example.mongodb.net/", auth: "aws", username: "", tag: "production", readOnly: true, lastUsed: now - 12 * 60000 },
  { ...base, id: "p2", name: "prod-ca-central", uri: "mongodb+srv://cluster1.example.mongodb.net/", auth: "password", username: "app_readonly", tag: "production", readOnly: true, lastUsed: now - 26 * 3600000 },
  { ...base, id: "p3", name: "qa", uri: "mongodb+srv://qa.example.mongodb.net/", auth: "password", username: "qa_admin", tag: "qa", readOnly: false, lastUsed: now - 3 * 60000 },
  { ...base, id: "p4", name: "dev", uri: "mongodb+srv://dev.example.mongodb.net/", auth: "aws", username: "", awsProfile: "dev", tag: "dev", readOnly: false, lastUsed: now - 3 * 86400000 },
  { ...base, id: "p5", name: "localhost", uri: "mongodb://localhost:27017", auth: "none", username: "", tag: "local", readOnly: false, hasPassword: false, lastUsed: now - 8 * 86400000 },
];

const server = { version: "8.0.4", topology: "Replica set atlas-qa-shard-0 · 3 nodes", latencyMs: 41 };
let openIds: string[] = (import.meta.env.VITE_DEMO_OPEN ?? "").split(",").filter(Boolean);

const handlers: Record<string, (args: any) => unknown> = {
  list_profiles: () => profiles,
  get_profile: ({ id }) => profiles.find((p) => p.id === id) ?? profiles[2],
  test_connection: () => ({ version: "8.0.4", topology: "Replica set atlas-qa-shard-0 · 3 nodes", latencyMs: 41 }),
  reconnect: () => server,
  open_connection: ({ id }) => {
    if (!openIds.includes(id)) openIds.push(id);
    return server;
  },
  cancel_connect: () => null,
  close_connection: ({ id }) => {
    openIds = openIds.filter((i) => i !== id);
  },
  list_open_connections: () =>
    openIds.map((id) => ({ profile: profiles.find((p) => p.id === id)!, server: id === "p1" ? { ...server, topology: "Replica set atlas-prod-shard-0 · 3 nodes" } : server })),
  list_databases: () => [
    { name: "admin", sizeOnDisk: 352256 },
    { name: "billing", sizeOnDisk: 912_000_000 },
    { name: "deliveries", sizeOnDisk: 3_100_000_000 },
    { name: "notifications", sizeOnDisk: 64_000_000 },
  ],
  list_collections: ({ db }) =>
    db === "deliveries"
      ? ["drivers", "events", "orders", "routes", "tenants", "zip_timezones"].map((name) => ({ name, kind: "collection" })).concat([{ name: "late_orders", kind: "view" }])
      : [{ name: "items", kind: "collection" }],
  find: ({ request }) => {
    const base = import.meta.env.VITE_DEMO_BIG ? [bigDoc(), ...docs] : import.meta.env.VITE_DEMO_MANY ? manyDocs() : docs;
    const lookups = (request?.lookups ?? []) as { from: string; as: string; firstOnly: boolean }[];
    const joined = lookups.reduce((ds, l) => ds.map((d, i) => withDriver(d, l.as || l.from, l.firstOnly, i)), base as any[]);
    // Simple inclusion projections ({ a: 1, b: 1 }) so screenshots can pick columns.
    const keep = [...String(request?.projection ?? "").matchAll(/([\w$]+)\s*:\s*1/g)].map((m) => m[1]);
    const shown = keep.length
      ? joined.map((d) => ({ ...d, tree: { ...d.tree, children: d.tree.children.filter((c: any) => c.key === "_id" || keep.includes(c.key)) } }))
      : joined;
    return { docs: shown, elapsedMs: lookups.length ? 31 : 18, skip: 0, hasMore: true };
  },
  sample_fields: ({ collection }) =>
    collection === "drivers"
      ? ["_id", "name", "phone", "homeDepot", "vehicle", "vehicle.type", "vehicle.plate", "rating", "active"]
      : ["_id", "orderNo", "tenantId", "status", "eta", "attempts", "codAmount", "signatureRequired", "driver", "driver.id", "driver.vehicle", "driver.phoneVerified", "stops", "stops.zip", "stops.seq", "stops.tz", "items", "proofOfDelivery"],
  count_documents: () => 1284,
  format_document: ({ text }) => text,

  // Export / import (VITE_DEMO_JOBS=1 shows a running export in the main window).
  list_jobs: () => (import.meta.env.VITE_DEMO_JOBS ? demoJobs : []),
  default_export_folder: () => "/Users/david/Downloads",
  path_status: () => ({ exists: false, isDir: false, emptyDir: false, parentExists: true }),
  scan_import_source: ({ path }) => ({
    path,
    isDir: true,
    notes: [],
    items: ["drivers", "events", "orders", "routes", "tenants", "zip_timezones"].map((collection, i) => ({
      dataFile: `${path}/deliveries/${collection}.bson.gz`,
      metadataFile: `${path}/deliveries/${collection}.metadata.json.gz`,
      format: "bson",
      gzip: true,
      db: "deliveries",
      collection,
      bytes: [182_000, 96_400_000, 412_000_000, 8_300_000, 21_000, 1_900_000][i],
      kind: "collection",
    })),
  }),
  import_preview: ({ targets }) =>
    targets.map((t: { db: string; collection: string }, i: number) => ({ ...t, exists: i % 3 === 1, documents: i % 3 === 1 ? 48_210 : 0 })),
};

const demoJobs = [
  {
    id: "j1", kind: "export", connId: "p3", title: "Export deliveries", state: "running",
    doneDocs: 1_284_550, totalDocs: 2_310_400, doneBytes: 0, totalBytes: 0, current: "deliveries.orders",
    warnings: [], startedAt: now - 42_000,
  },
  {
    id: "j2", kind: "import", connId: "p5", title: "Import into billing.invoices", state: "done",
    doneDocs: 48_210, totalDocs: 0, doneBytes: 9_100_000, totalBytes: 9_100_000, current: "",
    message: "Imported 48,210 documents into 1 collection (3 indexes rebuilt).", warnings: [], startedAt: now - 300_000, finishedAt: now - 240_000,
  },
];

export async function demoInvoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  await new Promise((r) => setTimeout(r, 60));
  const h = handlers[cmd];
  return (h ? h(args) : undefined) as T;
}

// Joined driver records for the lookup screenshots.
const DRIVERS: Record<string, [string, string, string, number]> = {
  drv_2291: ["Maya Cohen", "Toronto West", "CA-BXT-2291", 4.9],
  drv_1874: ["Liam Patel", "Toronto East", "CA-VAN-1874", 4.7],
  drv_3050: ["Noah Tremblay", "Mississauga", "CA-BXT-3050", 4.8],
  drv_0412: ["Ava Martinez", "Queens", "NY-VAN-0412", 4.6],
  drv_7781: ["Ethan Brooks", "Oakland", "CA-BXT-7781", 4.9],
};

function withDriver(d: any, as: string, firstOnly: boolean, index: number) {
  const driverNode = d.tree.children.find((c: any) => c.key === "driver");
  const id = driverNode?.children?.find((c: any) => c.key === "id")?.value ?? "drv_2291";
  const [name, depot, plate, rating] = DRIVERS[id] ?? DRIVERS.drv_2291;
  const record = {
    key: firstOnly ? as : "[0]", typeName: "Object", value: "{ 5 fields }",
    children: [
      { key: "_id", typeName: "String", value: id },
      { key: "name", typeName: "String", value: name },
      { key: "homeDepot", typeName: "String", value: depot },
      { key: "vehicle", typeName: "Object", value: "{ 2 fields }", children: [
        { key: "type", typeName: "String", value: driverNode?.children?.[1]?.value ?? "van" },
        { key: "plate", typeName: "String", value: plate },
      ] },
      { key: "rating", typeName: "Double", value: String(rating) },
    ],
  };
  const node = firstOnly ? record : { key: as, typeName: "Array", value: "[ 1 element ]", children: [record] };
  const body = `{ _id: "${id}", name: "${name}", homeDepot: "${depot}", vehicle: { type: "${record.children[3].children![0].value}", plate: "${plate}" }, rating: ${rating} }`;
  const line = `  ${as}: ${firstOnly ? body : `[ ${body} ]`}`;
  const add = (shell: string) => shell.replace(/\n}$/, `,\n${line}\n}`);
  return {
    ...d,
    shell: add(d.shell),
    shellWithoutId: add(d.shellWithoutId),
    tree: { ...d.tree, value: `{ ${d.tree.children.length + 1} fields }`, children: [...d.tree.children, node], key: d.tree.key.replace(/^\(\d+\)/, `(${index + 1})`) },
  };
}

/** More orders for the table screenshots: the sample orders with other numbers, tenants and times. */
function manyDocs() {
  const tenants = ["acme-ca", "northline", "metro-ny", "bayfreight", "acme-ca", "harborline"];
  const statuses = ["out_for_delivery", "delivered", "out_for_delivery", "scheduled", "failed_attempt", "delivered"];
  const out: any[] = [];
  for (let i = 0; i < 18; i++) {
    const d = (docs as any[])[i % docs.length];
    if (i < docs.length) {
      out.push(d);
      continue;
    }
    const hex = (0x3e50 + i * 7).toString(16);
    const no = String(118440 + i * 6);
    const tenant = tenants[i % tenants.length];
    const status = statuses[i % statuses.length];
    const minutes = 15 * (i + 2);
    const eta = `2026-11-19T${String(14 + Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00Z`;
    const swap = (t: string) =>
      t
        .replace(/6735a1f\wc2e4b81a9d0f\w{4}/g, `6735a1f4c2e4b81a9d0f${hex}`)
        .replace(/ORD-2026-\d+/g, `ORD-2026-${no}`)
        .replace(/tenantId: "[^"]+"/, `tenantId: "${tenant}"`)
        .replace(/status: "[^"]+"/, `status: "${status}"`)
        .replace(/eta: ISODate\("[^"]+"\)/, `eta: ISODate("${eta}")`);
    const tree = JSON.parse(JSON.stringify(d.tree));
    tree.key = `(${i + 1}) { _id: 6735a1f4c2e4b81a9d0f${hex} }`;
    for (const c of tree.children) {
      if (c.key === "_id") c.value = `6735a1f4c2e4b81a9d0f${hex}`;
      if (c.key === "orderNo") c.value = `ORD-2026-${no}`;
      if (c.key === "tenantId") c.value = tenant;
      if (c.key === "status") c.value = status;
      if (c.key === "eta") c.value = eta;
    }
    out.push({ id: `ObjectId("6735a1f4c2e4b81a9d0f${hex}")`, shell: swap(d.shell), shellWithoutId: swap(d.shellWithoutId), tree });
  }
  return out;
}

/** A very large config-style document (stress test for the editor). */
function bigDoc() {
  const lines: string[] = ['{', '  _id: ObjectId("6a38c9827895a6b13fe20174"),'];
  const children = [];
  for (let i = 0; i < 400; i++) {
    const blob = Array.from({ length: 12 }, (_, k) => ((i * 7919 + k * 104729) % 1e9).toString(36)).join("").repeat(20);
    lines.push(`  service_${i}: {`, `    apiKey: "${blob.slice(0, 64)}",`, `    certificate: "${blob}",`, `    url: "https://svc${i}.example.com/hook",`, `    enabled: true`, `  },`);
    children.push({ key: `service_${i}`, typeName: "Object", value: "{ 4 fields }" });
  }
  lines.push('  last: 1', "}");
  const shell = lines.join("\n");
  return {
    id: 'ObjectId("6a38c9827895a6b13fe20174")',
    shell,
    shellWithoutId: shell.replace('  _id: ObjectId("6a38c9827895a6b13fe20174"),\n', ""),
    tree: { key: "(0) { _id: 6a38c9827895a6b13fe20174 }", typeName: "Document", value: "{ 402 fields }", children },
  };
}
