await page.getByRole("button", { name: "Inbox", exact: true }).click();
return "inbox shown";
