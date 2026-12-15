import { createSettingsActions, createWizardActions } from "../../src/ui/page-actions";
import type { Composition } from "../../src/composition";
import type { World } from "../application/onboarding-rig";

/** Marks the user gesture as live for exactly the duration of a click's dispatch: the capture listener runs before the target's handlers, the bubble listener after. */
export function trackGesture(doc: Document, world: World): void {
  let live = false;
  doc.addEventListener("click", () => (live = true), true);
  doc.addEventListener("click", () => (live = false), false);
  world.origins.gestureLive = () => live;
  const original = world.mailPermissions.request.bind(world.mailPermissions);
  world.mailPermissions.request = (p) => {
    gestureAtMailRequest.push(live);
    return original(p);
  };
}
export const gestureAtMailRequest: boolean[] = [];

export const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

export const click = (el: Element | null | undefined) => {
  if (!el) throw new Error("no element to click");
  (el as HTMLElement).click();
};

export const buttonByText = (root: ParentNode, text: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll("button")].find((b) => b.textContent === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
};

export const setValue = (root: ParentNode, name: string, value: string) => {
  const el = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
  if (!el) throw new Error(`no field ${name}`);
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
};

export { createSettingsActions, createWizardActions };
export type { Composition };
