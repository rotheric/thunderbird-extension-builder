await page.getByRole("button", { name: "Assistant" }).click(); await page.waitForTimeout(500);
await page.getByRole("button", { name: "Semantic search" }).click(); await page.waitForTimeout(1200);
const v = page.locator("section.view");
await v.getByRole("searchbox").pressSequentially("bills I still have to pay", { delay: 60 }); await page.waitForTimeout(600);
await v.getByRole("button", { name: "Search", exact: true }).click();
await v.getByRole("status").filter({ hasText: "result" }).waitFor({ timeout: 60000 });
return await v.getByRole("status").first().textContent();
