// Fixture vendor package: eval() reachable only behind a flag the host never sets.
export function run(flag) {
  return flag ? eval("1 + 1") : 0;
}
