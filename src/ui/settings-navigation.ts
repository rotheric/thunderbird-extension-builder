import type { SettingsModel } from "../application";
import { h } from "./dom";

const groups = new Map([
  ["general", "General"], ["models", "Models"], ["search", "Search & indexing"],
  ["automation", "Automation"], ["tools", "External tools"], ["privacy", "Privacy & data"],
]);

/** Group already-mounted sections, so category changes neither redraw forms nor lose edits.
 * Keep controls for existing configurations even when a fork removes their consumers. */
export function organizeSettings(
  page: HTMLElement,
  model: SettingsModel,
  features: readonly string[],
  modules: readonly { id: string; category?: string }[],
  hasWizardSteps: boolean,
): (hash: string) => void {
  const doc = page.ownerDocument;
  const index = model.indexing;
  const search = features.includes("search") || !!model.embedding.config || !!index.jobs.length || index.future.enabled || !!index.otherSpaceVectors;
  const sections = new Map<string, string>([["section-clear-all", "privacy"]]);
  if (features.some(f => f !== "tools") || hasWizardSteps) sections.set("section-onboarding", "general");
  if (features.includes("generative") || !!model.generative.config) sections.set("section-generative", "models");
  if (search) {
    sections.set("section-embedding", "models");
    sections.set("section-indexing", "search");
  }
  if (features.includes("tools") || model.mcp.length) sections.set("section-mcp", "tools");
  for (const { id, category } of modules) {
    sections.set(`section-module-${id}`, category && groups.has(category) ? category : "general");
  }
  const nav = h(doc, "nav", { attrs: { "aria-label": "Settings categories" } });
  const panels = new Map<string, { link: HTMLAnchorElement; panel: HTMLElement }>();
  for (const [key, title] of groups) {
    if (![...sections.values()].includes(key)) continue;
    const link = h(doc, "a", { text: title, attrs: { href: `#${key}` } });
    nav.append(link);
    const panel = h(doc, "div", { class: "preferences-group", attrs: { role: "region", "aria-label": title } });
    panels.set(key, { link, panel });
  }
  for (const child of Array.from(page.children)) {
    const group = sections.get(child.id);
    if (group) panels.get(group)!.panel.append(child);
    else child.remove();
  }
  if (search && sections.has("section-onboarding")) {
    panels.get("search")!.panel.prepend(h(doc, "a", { attrs: { href: "#general" }, text: "Change indexed folders in setup" }));
  }
  page.classList.add("preferences");
  if (panels.size > 1) page.append(nav);
  for (const { panel } of panels.values()) page.append(panel);
  return (hash) => {
    const active = panels.get(hash.slice(1)) ?? panels.values().next().value;
    for (const entry of panels.values()) {
      entry.panel.hidden = entry !== active;
      if (entry === active) entry.link.setAttribute("aria-current", "page");
      else entry.link.removeAttribute("aria-current");
    }
  };
}
