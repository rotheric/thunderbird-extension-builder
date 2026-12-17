await page.evaluate(() => window.demo.show("slides"));
await page.keyboard.press("ArrowRight");
return await page.locator("#slide-no").textContent();
