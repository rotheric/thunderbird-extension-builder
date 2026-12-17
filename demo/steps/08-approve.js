await page.locator("dialog[open]").getByRole("button", { name: "Add tag" }).click();
const v = page.locator("section.view");
await v.getByRole("status").filter({ hasText: "Tagged" }).waitFor({ timeout: 30000 });
await page.waitForTimeout(2000);
await page.getByRole("button", { name: "Inbox", exact: true }).click();
return "tagged; inbox shown";
