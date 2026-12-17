await page.getByRole("button", { name: "Assistant" }).click(); await page.waitForTimeout(800);
await page.getByRole("button", { name: "Inbox briefing" }).click(); await page.waitForTimeout(1500);
const v = page.locator("section.view");
await v.getByRole("button", { name: "Generate briefing" }).click();
const cancel = v.getByRole("button", { name: "Cancel" });
await page.waitForFunction(() => document.querySelector("section.view")?.innerText.includes("Writing the briefing") !== false, null, { timeout: 5000 }).catch(() => {});
for (let i = 0; i < 300 && !(await cancel.isDisabled()); i++) await page.waitForTimeout(1000);
return { status: await v.getByRole("status").first().textContent(), headings: await v.locator("h3").allTextContents() };
