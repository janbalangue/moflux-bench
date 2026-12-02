/** Helpers for reading parsed JSON whose shape has not been checked, and for walking a record by its keys. */

/** True for any non-null object, arrays included. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Reads a nested field the way an optional chain would: `dig(body, "error",
 * "detail")` is `body?.error?.detail`. A step through anything that is not an
 * object yields undefined.
 */
export function dig(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/** The keys of a record, typed as its keys. */
export function keysOf<Key extends string>(record: Record<Key, unknown>): Key[] {
  const keys: Key[] = [];
  for (const key in record) keys.push(key);
  return keys;
}
