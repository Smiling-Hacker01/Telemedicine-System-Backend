/**
 * Deterministic JSON serialisation: object keys are sorted recursively, so two
 * payloads that differ only in key order produce the same string (and hash).
 * Used for idempotency request fingerprints.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object" && !(value instanceof Date)) {
    const source = value as Record<string, unknown>;
    return Object.keys(source)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = sortKeys(source[key]);
        return acc;
      }, {});
  }
  return value;
}
