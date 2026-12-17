// @vitest-environment jsdom
import { expect, it } from "vitest";
import { bindReadPermission, actionBar, disclosure, settingsLink } from "../../src/presentation/dom";

it("keeps the task open and treats settings labels and extra options as plain text", () => {
  const link = settingsLink(document, "models", "<script>");
  const options = disclosure(document, "<img>", actionBar(document, link));
  expect(options.open).toBe(false);
  expect(options.querySelector("script,img")).toBeNull();
  expect(link.target).toBe("_blank");
  expect(link.hash).toBe("#models");
});

it("hides a granted read request and shows it again after withdrawal without asking on focus", async () => {
  const button = document.createElement("button");
  let allowed = true;
  let prompts = 0;
  const off = bindReadPermission(button, {
    hasReadAccess: async () => allowed,
    requestReadAccess: async () => { prompts++; return { granted: true, message: "OK" }; },
  }, () => {}, "Unavailable");
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(button.hidden).toBe(true);
  allowed = false;
  window.dispatchEvent(new Event("focus"));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(button.hidden).toBe(false);
  expect(prompts).toBe(0);
  button.click();
  expect(prompts).toBe(1);
  off();
});

it("keeps a permission request available when the host check throws synchronously", () => {
  const button = document.createElement("button");
  button.hidden = true;
  const off = bindReadPermission(button, {
    hasReadAccess() { throw new Error("unavailable"); },
    requestReadAccess: async () => ({ granted: false, message: "Unavailable" }),
  }, () => {}, "Unavailable");
  expect(button.hidden).toBe(false);
  off();
});
