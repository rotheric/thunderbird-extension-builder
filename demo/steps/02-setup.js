// First-run setup: local generative model, local embedding model, mail access, the Inbox, index everything, review, confirm.
const w = page.locator("#wizard");
const pause = (ms = 1200) => page.waitForTimeout(ms);
const click = async (name) => { await w.getByRole("button", { name, exact: true }).click(); await pause(); };
await page.getByRole("button", { name: "First-run setup" }).click(); await pause(1500);
await click("Get started");
await w.getByLabel("Model name").pressSequentially("qwen3:4b-instruct-2507-q4_K_M", { delay: 25 }); await pause(600);
await click("Test connection"); await w.getByRole("status").filter({ hasText: "answered" }).waitFor({ timeout: 60000 }); await pause(1500);
await click("Save and continue");
await w.getByLabel("Model name").pressSequentially("nomic-embed-text", { delay: 40 }); await pause(600);
await click("Test connection"); await w.getByRole("status").filter({ hasText: "answered" }).waitFor({ timeout: 60000 }); await pause(1500);
await click("Save and continue");
await click("Allow reading mail");
await w.getByRole("checkbox", { name: "/Inbox" }).check(); await pause(1500);
await click("Continue");
await w.getByRole("radio", { name: "Index all messages in the chosen folders" }).check(); await pause(1500);
await click("Continue");
return "review step shown: run 03-confirm when ready";
