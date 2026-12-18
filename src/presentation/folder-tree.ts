import { button, h, uid } from "./dom";

type FolderRef = { accountId: string; path: string };
type Folder = FolderRef & { name: string };

/** One account per tree. Only listed folders can participate in a branch selection. */
export function folderTree(
  doc: Document,
  folders: readonly Folder[],
  selected: readonly FolderRef[],
  change: (selection: FolderRef[]) => void,
): HTMLElement {
  const tree = h(doc, "ul", { class: "folder-tree" });
  const children = new Map<string, Folder[]>();
  const chosen = new Set(selected.map(f => f.path));
  const boxes = new Map<string, HTMLInputElement>();
  const refresh: Array<() => void> = [];
  for (const folder of folders) children.set(folder.path, []);
  const roots: Folder[] = [];
  for (const folder of folders) {
    const parent = folder.path.slice(0, folder.path.lastIndexOf("/"));
    (children.get(parent) ?? roots).push(folder);
  }

  function update(paths: string[], checked: boolean) {
    for (const path of paths) {
      if (checked) chosen.add(path);
      else chosen.delete(path);
      boxes.get(path)!.checked = checked;
    }
    for (const sync of refresh) sync();
    change(folders.filter(f => chosen.has(f.path)).map(({ accountId, path }) => ({ accountId, path })));
  }

  function render({ accountId, name, path }: Folder, list: HTMLElement, parent?: HTMLInputElement): string[] {
    const box = h(doc, "input", { attrs: {
      type: "checkbox", name: "folder", value: JSON.stringify([accountId, path]), "aria-label": name + " (" + path + ")",
    } });
    boxes.set(path, box);
    box.checked = chosen.has(path);
    box.addEventListener("change", () => update([path], box.checked));
    const orphan = !parent && path.lastIndexOf("/") > 0;
    const label = h(doc, "label", { attrs: { title: path } }, box, orphan ? path : name);
    const row = h(doc, "div", { class: "folder" }, label);
    const item = h(doc, "li", {}, row);
    list.append(item);
    const paths = [path];
    const nested = children.get(path)!;
    let expand: ((open: boolean) => void) | undefined;
    let expanded = false;
    if (nested.length) {
      const group = h(doc, "ul", { id: uid("subfolders") });
      item.append(group);
      for (const child of nested) paths.push(...render(child, group, box));
      const toggle = button(doc, "", () => expand?.(!expanded));
      toggle.className = "folder-toggle";
      toggle.setAttribute("aria-controls", group.id);
      expand = open => {
        expanded = open;
        group.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        toggle.setAttribute("aria-label", (open ? "Collapse " : "Expand ") + path);
      };
      expand(paths.slice(1).some(p => chosen.has(p)));
      const count = h(doc, "span", { class: "hint" });
      const branch = button(doc, "", () => update(paths, !paths.every(p => chosen.has(p))));
      branch.className = "folder-branch";
      refresh.push(() => {
        const n = paths.filter(p => chosen.has(p)).length;
        count.textContent = `${n}/${paths.length} selected`;
        branch.textContent = n === paths.length ? "Clear with subfolders" : "Select with subfolders";
        branch.setAttribute("aria-label", branch.textContent + " for " + path);
      });
      row.prepend(toggle);
      row.append(count, branch);
    }
    box.addEventListener("keydown", event => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const visible = [...boxes.values()].filter(input => !input.closest("[hidden]"));
        const step = event.key === "ArrowDown" ? 1 : -1;
        visible[visible.indexOf(box) + step]?.focus();
      } else if (event.key === "ArrowRight" && nested.length) {
        if (!expanded) expand?.(true);
        else boxes.get(nested[0]!.path)!.focus();
      } else if (event.key === "ArrowLeft") {
        if (expanded) expand?.(false);
        else parent?.focus();
      } else return;
      event.preventDefault();
    });
    return paths;
  }
  for (const root of roots) render(root, tree);
  for (const sync of refresh) sync();
  return tree;
}
