// `GuardedActionsHost.interactiveScope(confirmation)` (S14): a page request's interactive scope asks its own confirmation (the requesting page),
// and so does every child of it (a tool dispatch's delegate); without one the host's confirmation is asked.
import { describe, expect, it } from "vitest";
import { DefaultExecutionPolicy, type GuardedActions } from "../../src/application";
import { ScriptedConfirmation, hostDeps, refs } from "../doubles/ports";

const tag = (actions: GuardedActions) => actions.mail.addTag(refs(1), "work");

describe("interactiveScope(confirmation)", () => {
  it("the given confirmation is asked by the scope, its children at any depth and a delegate derived from its actions; the host's never", async () => {
    const host = new ScriptedConfirmation(false);
    const deps = hostDeps(new DefaultExecutionPolicy(), host);
    const page = new ScriptedConfirmation(true);
    const scope = deps.guarded.interactiveScope(page);
    const child = scope.child();
    for (const actions of [scope.actions, child.actions, child.child().actions, deps.guarded.delegate(scope.actions).actions]) expect(await tag(actions)).toMatchObject({ status: "ok" });
    expect(page.requests).toHaveLength(4);
    expect(host.requests).toEqual([]);
  });

  it("omitted, the host's confirmation is asked (for the scope and its children)", async () => {
    const host = new ScriptedConfirmation(false);
    const deps = hostDeps(new DefaultExecutionPolicy(), host);
    const scope = deps.guarded.interactiveScope();
    expect(await tag(scope.actions)).toMatchObject({ status: "denied", reason: "declined" });
    expect(await tag(scope.child().actions)).toMatchObject({ status: "denied", reason: "declined" });
    expect(host.requests).toHaveLength(2);
    expect(deps.mail.calls).toEqual([]);
  });

  it("two scopes with different confirmations do not share them", async () => {
    const deps = hostDeps(new DefaultExecutionPolicy(), new ScriptedConfirmation(false));
    const a = new ScriptedConfirmation(true);
    const b = new ScriptedConfirmation(false);
    expect(await tag(deps.guarded.interactiveScope(a).actions)).toMatchObject({ status: "ok" });
    expect(await tag(deps.guarded.interactiveScope(b).actions)).toMatchObject({ status: "denied" });
    expect([a.requests.length, b.requests.length]).toEqual([1, 1]);
  });
});
