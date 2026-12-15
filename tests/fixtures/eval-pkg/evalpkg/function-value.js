// Fixture vendor module: reads the Function constructor as a value (like a list of intrinsics to
// inspect) without ever calling it.
export function intrinsicNames() {
  return [Function, Object].map((ctor) => ctor.name).join(",");
}
