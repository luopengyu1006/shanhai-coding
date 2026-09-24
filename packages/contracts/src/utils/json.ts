export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

function sortKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, JsonValue>;
    const sorted: Record<string, JsonValue> = {};
    for (const k of Object.keys(obj).sort()) {
      const v = obj[k];
      if (v === undefined) continue;
      sorted[k] = sortKeys(v as JsonValue);
    }
    return sorted;
  }
  return value;
}

export function canonicalize(value: unknown): JsonValue {
  return sortKeys(JSON.parse(JSON.stringify(value)) as JsonValue);
}

export function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}
