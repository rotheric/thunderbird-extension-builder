// Run from the repository root after npm run build. This browser never reaches
// a network. It renders the production pages with a synthetic Thunderbird host.
const { chromium, firefox } = require("playwright");
const { resolve, sep } = require("node:path");
const assert = require("node:assert/strict");
const build = resolve(process.env.UI_BUILD || "build");
const origin = "https://extension.invalid";
const failures = [];

function fixture(manifest) {
  const overview = {
    status: "ok", destination: "Ollama · nomic-embed-text · http://localhost:11434/v1",
    coverage: { state: "complete", inIndex: 842, indexed: 842, total: 842 }, space: "example",
  };
  const results = [
    ["Invoice for December", "Northwind Studio", "12 Dec 2026"],
    ["A reminder about your electricity bill", "Green River Energy", "10 Dec 2026"],
    ["Renewal payment due on Friday", "Marta Stein", "9 Dec 2026"],
    ["Your November account statement", "Customer Services", "1 Dec 2026"],
  ].map(([subject, from, date], i) => ({
    subject, from, date, score: 0.94 - i * 0.08, status: "resolved", id: String(i),
    ref: { accountId: "work", folderPath: "/Inbox", fingerprint: "example", lastNumericId: i + 1 },
  }));
  window.browser = {
    ...(location.search === "?message" ? {
      tabs: { query: async () => [{ id: 1 }] },
      messageDisplay: { getDisplayedMessages: async () => [{
        id: 17, author: "A. Example", subject: "Invoice", date: new Date(2026, 11, 5),
        folder: { accountId: "work", path: "/Inbox", name: "Inbox" }, size: 123,
      }] },
    } : {}),
    accounts: { list: async () => [{ id: "work", name: "Work" }, { id: "home", name: "Home" }] },
    storage: { local: { get: async () => ({ "tbas.accounts.active": ["work"] }) } },
    permissions: { contains: async () => false, getAll: async () => ({ permissions: [], origins: [] }) },
    runtime: {
      getManifest: () => manifest, getURL: path => new URL(path, location.origin).href, onMessage: { addListener() {} },
      async sendMessage({ type }) {
        switch (type) {
          case "tbas.search.coverage": return { ok: true, coverage: overview };
          case "tbas.search.query": return { ok: true, outcome: { ...overview, results } };
          case "tbas.jobs.list": return { ok: true, jobs: [] };
          case "tbas.jobs.index-stats": return { ok: true, stats: { otherSpaceVectors: 0 } };
          case "tbas.module.classification.status": {
            const folder = { accountId: "work", path: "/Inbox" };
            const rules = [{ tagKey: "tbas_class_invoice", prompt: "Match invoices awaiting payment.", enabled: true }];
            const accounts = [{ accountId: "work", enabled: true, folders: [folder], rules }];
            return { ok: true, folders: [{ ...folder, accountName: "Work", name: "Inbox" }], settings: { enabled: true, accounts, revision: 1 }, destination: { text: "Ollama on localhost" } };
          }
          default: return { ok: true, destination: null };
        }
      },
    },
  };
}

async function check(browser, colorScheme, width) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme });
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => failures.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = resolve(build, "." + url.pathname);
    if (url.origin !== origin || !path.startsWith(build + sep)) return route.abort();
    return route.fulfill({ path });
  });
  await page.addInitScript(fixture, require(resolve(build, "manifest.json")));
  async function visit(name) {
    await page.goto(origin + "/ui/pages/" + name);
    await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
  }
  async function audit(name, capture = false) {
    if (capture && process.argv.includes("--capture") && width === 1100 && colorScheme === "light") {
      await page.screenshot({ path: "docs/assets/screenshot-" + name + ".png", fullPage: true });
    }
    const label = [name, width, colorScheme].join(" ");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (overflow > 0) failures.push(label + " overflows by " + overflow + "px");
    const violations = await page.evaluate(async () => (await axe.run(document)).violations
      .filter(v => ["critical", "serious"].includes(v.impact))
      .map(v => [v.id, v.nodes.map(n => n.target)]));
    if (violations.length) failures.push(label + " " + JSON.stringify(violations));
    console.log(label, overflow, JSON.stringify(violations));
  }
  await visit("onboarding.html");
  await page.locator("#wizard button").first().waitFor();
  await audit("onboarding", true);
  await page.getByRole("button", { name: "Get started" }).press("Enter");
  await page.locator("#wizard [name=model]").waitFor();
  await audit("setup model");
  await visit("settings.html#models");
  await page.locator("#section-generative").waitFor();
  await audit("settings", true);
  for (const summary of await page.locator(".editor > summary:visible").all()) await summary.press("Enter");
  await audit("model forms");
  for (const hash of ["tools", "automation", "privacy", "general", "search"]) {
    await page.locator('a[href="#' + hash + '"]').first().press("Enter");
    await page.locator('a[href="#' + hash + '"][aria-current]').waitFor();
    if (hash === "tools") {
      await page.locator(".mcp-server summary").first().press("Enter");
      await page.locator(".mcp-server select[name=auth]").first().selectOption("oauth");
    }
    await audit(hash);
  }
  // Thunderbird sizes the popup from its content while the initial viewport is tiny.
  await page.setViewportSize({ width: 30, height: 800 });
  await visit("popup.html");
  await page.locator("#popup button").first().waitFor();
  const popupWidth = await page.locator(".popup main").evaluate(main => main.getBoundingClientRect().width);
  assert.ok(popupWidth >= 320, `Popup collapsed to ${popupWidth}px during initial sizing`);
  await page.setViewportSize({ width, height: 800 });
  await audit("popup");
  await visit("popup.html?message");
  await page.locator("#popup .model-offer:visible").waitFor();
  assert.equal(await page.locator('#popup a[href$="#models"]:visible').count(), 1);
  assert.equal(await page.locator("#popup [data-needs-model]:visible").count(), 0);
  await audit("popup without model");
  await visit("space.html#chat");
  await page.locator("#chat-input").fill("draft");
  await audit("chat");
  await page.locator('[data-view="filter"]').press("Enter");
  await page.locator("#filter-condition").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.tagName), "H2");
  await audit("filter");
  await page.locator("#filter-scope").selectOption("lastDays");
  await page.locator("#filter-days").fill("14");
  await page.locator("#filter-condition").fill("Has a deadline");
  await page.locator("#filter-model").evaluate(input => { input.closest("details").open = true; });
  await page.locator("#filter-model").fill("demo-override");
  await audit("filter expanded");
  await page.goBack();
  assert.equal(await page.locator("#chat-input").inputValue(), "draft");
  await page.goForward();
  await page.locator("#filter-condition").waitFor();
  assert.equal(await page.locator("#filter-model:visible").inputValue(), "demo-override");
  assert.equal(await page.locator("#filter-days:visible").inputValue(), "14");
  assert.equal(await page.locator("#filter-condition").inputValue(), "Has a deadline");
  await page.locator('[data-view="briefing"]').press("Enter");
  await audit("briefing");
  await page.locator('[data-view="semantic-search"]').press("Enter");
  await page.locator("#search-query").fill("bills I still need to pay");
  await page.locator("#search-query").press("Enter");
  await page.locator("#search-results li").nth(3).waitFor();
  await page.evaluate(() => { document.activeElement.blur(); window.scrollTo(0, 0); });
  await audit("semantic-search", true);
  await page.close();
}

(async () => {
  const browser = await (process.argv.includes("--firefox") ? firefox : chromium).launch();
  try {
    await check(browser, "light", 1100);
    await check(browser, "dark", 360);
    assert.deepEqual(failures, []);
  } finally { await browser.close(); }
})();
