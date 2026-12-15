/** A value that survives `JSON.stringify` / `JSON.parse` unchanged. Records and tool results use it. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const isPlainObject = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
};

/** `JSON.stringify` calls `toJSON` when it finds one, own or inherited (enumerable or not), and serializes its result instead of the value. */
const hasToJSON = (value: object): boolean => {
  for (let o: object | null = value; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) if (Object.hasOwn(o, "toJSON")) return true;
  return false;
};

/** An own property defined by a getter or setter rather than a value. */
const isAccessor = (value: object, key: PropertyKey): boolean => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && !("value" in descriptor);
};

/**
 * Throws `TypeError` unless `value` is exactly representable as JSON: `null`, booleans, strings, finite numbers,
 * dense arrays (no own keys beyond the indices and `length`) and plain objects (prototype `Object.prototype` or `null`, no symbol keys) of such values. Rejected,
 * with the path of the offender: `undefined` (also nested in objects and arrays, where `JSON.stringify` would
 * silently drop or null it), `NaN` and `±Infinity` (serialized as `null`), functions, symbols, bigint, array holes,
 * non-plain objects (`Date`, `Map`, class instances, typed arrays, ...), non-enumerable own properties (`JSON.stringify` omits them), a `toJSON`
 * on an object or array (own or inherited, enumerable or not: `JSON.stringify` would serialize what it returns instead), accessor
 * properties (getters and setters) and cycles. Shared, acyclic references are fine.
 *
 * Accessors are rejected outright rather than read once. A getter can return a different value each time it is read, and
 * validation and the copy that follows (`cloneJson`) are two traversals: a getter could pass the first and hand the copy
 * something invalid, or something else. Data properties of a plain object or array cannot change between the two, so what
 * was validated is what is copied.
 */
export function assertJson(value: unknown, path = "$", ancestors = new Set<object>()): void {
  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`${path}: ${String(value)} is not JSON-serializable`);
      return;
    case "object":
      break;
    default:
      throw new TypeError(`${path}: ${typeof value} is not JSON-serializable`);
  }
  if (value === null) return;
  if (ancestors.has(value)) throw new TypeError(`${path}: cyclic value is not JSON-serializable`);
  if (hasToJSON(value)) throw new TypeError(`${path}: a value with toJSON is not JSON-serializable`);
  ancestors.add(value);
  if (Array.isArray(value)) {
    // Only the indices and `length` may be own keys: JSON.stringify silently drops any other property of an array.
    if (Reflect.ownKeys(value).length !== value.length + 1) throw new TypeError(`${path}: array with extra own properties is not JSON-serializable`);
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw new TypeError(`${path}[${i}]: array hole is not JSON-serializable`);
      if (!Object.prototype.propertyIsEnumerable.call(value, i)) throw new TypeError(`${path}[${i}]: non-enumerable element is not JSON-serializable`);
      if (isAccessor(value, i)) throw new TypeError(`${path}[${i}]: accessor property is not JSON-serializable`);
      assertJson(value[i], `${path}[${i}]`, ancestors);
    }
  } else {
    if (!isPlainObject(value)) throw new TypeError(`${path}: non-plain object is not JSON-serializable`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError(`${path}: symbol keys are not JSON-serializable`);
    if (Object.getOwnPropertyNames(value).length !== Object.keys(value).length) throw new TypeError(`${path}: non-enumerable own properties are not JSON-serializable`);
    for (const key of Object.keys(value)) if (isAccessor(value, key)) throw new TypeError(`${path}.${key}: accessor property is not JSON-serializable`);
    for (const key of Object.keys(value)) assertJson((value as Record<string, unknown>)[key], `${path}.${key}`, ancestors);
  }
  ancestors.delete(value);
}

/**
 * Deep copy through JSON. Every `RecordStore` implementation stores and returns copies made by this
 * function, so callers can never alias stored state, and the in-memory double and IndexedDB agree on
 * what "a storable value" is: anything `assertJson` accepts. Throws `TypeError` for every other value
 * (see `assertJson`); nothing is silently dropped or rewritten.
 */
export function cloneJson<T>(value: T): T {
  assertJson(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Freezes `value` and everything reachable from it (own enumerable properties, arrays) in place; returns it. */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  return value;
}
