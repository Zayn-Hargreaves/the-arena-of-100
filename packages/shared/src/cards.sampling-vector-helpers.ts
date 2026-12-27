import {
  loadSamplingVector,
  type SamplingVector,
} from "./cards.sampling-vectors";

export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  Object.freeze(value);
  for (const k of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[k], seen);
  }
  return value;
}

export function getImmutableSamplingVector(label: string): SamplingVector {
  // Clone first so we don't freeze the module-level VECTOR_*
  // singleton returned by loadSamplingVector — deep-freezing the
  // shared vector would corrupt a subsequent direct
  // loadSamplingVector() call that expects a mutable (but
  // readonly) reference.
  return deepFreeze(
    structuredClone(loadSamplingVector(label)),
  ) as SamplingVector;
}

export function canonicalSerialize(value: unknown): string {
  return canonicalSerializeInner(value, new WeakSet<object>());
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function assertPlainObject(value: object): void {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    return;
  }
  const ctor =
    typeof proto === "object" && proto !== null && "constructor" in proto
      ? (proto as { constructor?: { name?: string } }).constructor?.name
      : undefined;
  throw new TypeError(
    `canonicalSerialize: ${ctor ?? "class"} instance is not a serializable plain object`,
  );
}

function serializeArray(value: unknown[], ancestors: WeakSet<object>): string {
  const parts = new Array<string>(value.length);
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) {
      throw new TypeError(
        `canonicalSerialize: array contains a hole at index ${i}`,
      );
    }
    const v = value[i];
    const s = canonicalSerializeInner(v, ancestors);
    if (typeof s !== "string" || s.length === 0) {
      throw new TypeError(
        `canonicalSerialize: array element at index ${i} is not a non-empty string (type: ${typeof v})`,
      );
    }
    parts[i] = s;
  }
  return "[" + parts.join(",") + "]";
}

function serializePlainObject(
  value: Record<string, unknown>,
  ancestors: WeakSet<object>,
): string {
  assertPlainObject(value);
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort(compareCodeUnits);
  const entries = keys.map((k) => {
    const s = canonicalSerializeInner(value[k], ancestors);
    return JSON.stringify(k) + ":" + s;
  });
  return "{" + entries.join(",") + "}";
}

function canonicalSerializeInner(
  value: unknown,
  ancestors: WeakSet<object>,
): string {
  if (value === undefined) {
    throw new TypeError(
      "canonicalSerialize: undefined is not a serializable value",
    );
  }
  if (typeof value === "function" || typeof value === "symbol") {
    throw new TypeError(
      `canonicalSerialize: ${typeof value} is not a serializable value`,
    );
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (ancestors.has(value)) {
    throw new TypeError("canonicalSerialize: cyclic value is not serializable");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return serializeArray(value, ancestors);
    }
    return serializePlainObject(value as Record<string, unknown>, ancestors);
  } finally {
    ancestors.delete(value);
  }
}
