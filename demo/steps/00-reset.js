// A fresh demo: reload (empty mailbox state, no settings), first slide.
await page.setViewportSize({ width: 1280, height: 800 });
await page.reload();
await page.waitForFunction(() => window.demo !== undefined);
await page.evaluate(() => { window.demo.show("slides"); window.demo.slide(0); });
return "reset: slide 1";
