await page.getByRole("button", { name: "Assistant" }).click(); await page.waitForTimeout(500);
await page.getByRole("button", { name: "Prompt filter" }).click(); await page.waitForTimeout(1200);
const v = page.locator("section.view");
await v.getByLabel("Condition (what a matching email must satisfy)").pressSequentially("asks me to pay, sign or reply by a deadline", { delay: 45 });
await page.waitForTimeout(600);
await v.getByRole("combobox", { name: "Messages to check" }).selectOption({ label: "Last N days" }); await page.waitForTimeout(800);
await v.getByRole("button", { name: "Run filter (dry run)" }).click();
await v.getByRole("status").filter({ hasText: "Nothing was tagged" }).waitFor({ timeout: 240000 });
return await v.getByRole("status").first().textContent();
