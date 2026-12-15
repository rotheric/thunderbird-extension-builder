import { describeConfirmation } from "../application";
import type { ConfirmationRequest, UserConfirmation } from "../domain";
import { button, h } from "./dom";

/**
 * A `UserConfirmation` over a modal `<dialog>`: it shows `describeConfirmation(request)` (for an MCP call the server, the tool,
 * the arguments and the ORIGIN the call goes to) and resolves true only on the approve button. Escape, the decline button, a
 * cancelled signal and a dialog that cannot open are all a decline.
 */
export function createDialogConfirmation(doc: Document): UserConfirmation {
  return {
    confirm(request: ConfirmationRequest, options?: { signal?: AbortSignal }): Promise<boolean> {
      const text = describeConfirmation(request);
      return new Promise<boolean>((resolve) => {
        const dialog = h(doc, "dialog", { class: "confirm", attrs: { "aria-labelledby": "confirm-title" } });
        let settled = false;
        const finish = (approved: boolean): void => {
          if (settled) return;
          settled = true;
          options?.signal?.removeEventListener("abort", onAbort);
          if (dialog.open) dialog.close();
          dialog.remove();
          resolve(approved);
        };
        const onAbort = (): void => finish(false);
        if (options?.signal?.aborted) return resolve(false);
        options?.signal?.addEventListener("abort", onAbort);
        dialog.addEventListener("cancel", () => finish(false));
        dialog.addEventListener("close", () => finish(false));
        dialog.append(
          h(doc, "h2", { id: "confirm-title", text: text.title }),
          ...text.lines.map((line) => h(doc, "p", { class: "confirm-line", text: line })),
          h(doc, "div", { class: "row" }, button(doc, text.decline, () => finish(false)), button(doc, text.approve, () => finish(true), { kind: "primary" })),
        );
        doc.body.append(dialog);
        try {
          dialog.showModal();
        } catch {
          finish(false);
        }
      });
    },
  };
}
