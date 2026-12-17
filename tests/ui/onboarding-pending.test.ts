// @vitest-environment jsdom
// The wizard keeps the user on a step while one of its actions is pending (a model save or test, the mail permission request): Continue, Skip and Back are
// disabled and do nothing, so the outcome is shown on the step it belongs to; they come back when the action settles. The welcome text tells the setup actions
// (which act at once) from the indexing of message content (which waits for the confirmation).
import { describe, expect, it } from "vitest";
import type { MailLoad, SaveOutcome, TestOutcome } from "../../src/application";
import { WELCOME_TEXT, mountWizard, type WizardActions } from "../../src/ui/onboarding-view";
import { world } from "../application/onboarding-rig";
import { buttonByText, click, createWizardActions, flush, trackGesture } from "./ui-rig";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

async function mount(over: (real: WizardActions) => Partial<WizardActions>) {
  const w = world();
  trackGesture(document, w);
  w.startBackground();
  const page = w.startPage();
  const flow = page.createOnboarding();
  const real = createWizardActions(page, flow);
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  mountWizard(document, container, flow, { ...real, ...over(real) });
  await flush();
  return { container, flow };
}
const title = (c: HTMLElement) => c.querySelector("h2")!.textContent;
const navOf = (c: HTMLElement) => ["Back", "Save and continue", "Skip for now"].map((label) => buttonByText(c, label));

describe("a pending step action holds the wizard on its step", () => {
  it("Save pending: Continue, Skip and Back are disabled and do nothing; a failed save shows its error on the same step, and the step can be left again", async () => {
    const save = deferred<SaveOutcome>();
    const { container, flow } = await mount(() => ({ saveModel: () => save.promise }));
    click(buttonByText(container, "Get started"));
    await flush();
    expect(title(container)).toBe("Generative model");
    click(buttonByText(container, "Save and continue"));
    expect(navOf(container).map((b) => b.disabled)).toEqual([true, true, true]);
    for (const b of navOf(container)) {
      b.disabled = false; // even a click the disabled state would not have stopped moves nothing
      click(b);
    }
    await flush();
    expect(title(container)).toBe("Generative model");
    expect(flow.step).toBe("generative");
    save.resolve({ status: "invalid", message: "The base URL is not valid." });
    await flush();
    expect(title(container)).toBe("Generative model");
    expect(container.querySelector(".status")!.textContent).toBe("The base URL is not valid.");
    expect(navOf(container).map((b) => b.disabled)).toEqual([false, false, false]);
    click(buttonByText(container, "Skip for now"));
    await flush();
    expect(title(container)).toBe("Embedding model");
  });

  it("Test connection pending (and a rejected one): the same, and the error lands on the step it was started on", async () => {
    const test = deferred<TestOutcome>();
    const { container } = await mount(() => ({ testModel: () => test.promise }));
    click(buttonByText(container, "Get started"));
    await flush();
    click(buttonByText(container, "Skip for now"));
    await flush();
    expect(title(container)).toBe("Embedding model");
    click(buttonByText(container, "Test connection"));
    expect(navOf(container).every((b) => b.disabled)).toBe(true);
    click(buttonByText(container, "Back"));
    await flush();
    expect(title(container)).toBe("Embedding model");
    test.reject(new Error("the background did not answer"));
    await flush();
    expect(title(container)).toBe("Embedding model");
    expect(container.querySelector(".status")!.textContent).toBe("That did not work. Try again.");
    expect(navOf(container).every((b) => !b.disabled)).toBe(true);
  });

  it("the mail step: while Allow reading mail is pending, Continue and Back are disabled", async () => {
    const allow = deferred<MailLoad>();
    const { container } = await mount(() => ({ allowMail: () => allow.promise }));
    click(buttonByText(container, "Get started"));
    await flush();
    click(buttonByText(container, "Skip for now"));
    await flush();
    click(buttonByText(container, "Skip for now"));
    await flush();
    expect(title(container)).toBe("Mail access");
    click(buttonByText(container, "Allow reading mail"));
    expect([buttonByText(container, "Back").disabled, buttonByText(container, "Continue").disabled]).toEqual([true, true]);
    click(buttonByText(container, "Continue"));
    await flush();
    expect(title(container)).toBe("Mail access");
    allow.resolve({ status: "permission_needed", message: "Not allowed." });
    await flush();
    expect(title(container)).toBe("Mail access");
    expect(container.textContent).toContain("Not allowed.");
    expect(buttonByText(container, "Continue").disabled).toBe(false);
  });
});

describe("the welcome text is true of the steps that follow", () => {
  it("tells the setup actions, which act at once, from message content, which waits for the confirmation", async () => {
    const { container } = await mount(() => ({}));
    const text = container.querySelector("#welcome-text")!.textContent!;
    expect(text).toBe(WELCOME_TEXT);
    expect(text).toContain("This wizard starts indexing only after confirmation. Other features you use can already send mail");
    for (const action of ["Save and continue stores a model immediately", "Test connection sends a test request", "Allow reading mail grants the permission"]) expect(text).toContain(action);
    // The old sentence promised that nothing at all is read or sent before the end, which a test connection or the folder listing contradicts.
    expect(text).not.toContain("Nothing is read, indexed or sent anywhere");
  });
});
