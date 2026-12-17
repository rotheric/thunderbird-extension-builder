const w = page.locator("#wizard");
await w.getByRole("button", { name: "Confirm and finish" }).click();
await w.getByRole("status").filter({ hasText: "Indexing" }).waitFor({ timeout: 30000 });
return await w.getByRole("status").last().textContent();
