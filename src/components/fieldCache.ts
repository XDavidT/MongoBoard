import { api } from "../api";

/** Sampled field paths per connection/db/collection, kept for a few minutes so tabs share them. */
const cache = new Map<string, { at: number; fields: Promise<string[]> }>();
const TTL_MS = 5 * 60 * 1000;

export function sampledFields(id: string, db: string, collection: string): Promise<string[]> {
  const key = `${id}\u0000${db}\u0000${collection}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.fields;
  const fields = api.sampleFields(id, db, collection).catch((e) => {
    cache.delete(key);
    throw e;
  });
  cache.set(key, { at: Date.now(), fields });
  return fields;
}
