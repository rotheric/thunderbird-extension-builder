// Enable tagging, ask to tag; the IMAP notice is acknowledged and the confirmation dialog stays open for the presenter.
const v = page.locator("section.view");
await v.getByRole("button", { name: "Allow tagging messages" }).click(); await page.waitForTimeout(1200);
await v.getByRole("button", { name: "Tag matches and show the tag folder" }).click(); await page.waitForTimeout(1500);
const ack = v.getByRole("button", { name: "I understand, tag the matches" });
if (await ack.count()) { await page.waitForTimeout(2500); await ack.click(); }
await page.locator("dialog[open]").waitFor({ timeout: 30000 });
return await page.locator("dialog[open]").innerText();
