import { ACTIVE_ACCOUNTS_KEY } from "../application/account-activation";

/** Redraw open views after access changes so a previously displayed message cannot remain visible. */
export function onAccountChange(redraw: () => void): void {
  browser.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && Object.hasOwn(changes, ACTIVE_ACCOUNTS_KEY)) redraw();
  });
}
