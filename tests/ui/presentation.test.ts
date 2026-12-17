// @vitest-environment jsdom
import { expect, it } from "vitest";
import { actionBar, disclosure, settingsLink } from "../../src/presentation/dom";

it("keeps the task open and treats settings labels and extra options as plain text", () => {
  const link = settingsLink(document, "models", "<script>");
  const options = disclosure(document, "<img>", actionBar(document, link));
  expect(options.open).toBe(false);
  expect(options.querySelector("script,img")).toBeNull();
  expect(link.target).toBe("_blank");
  expect(link.hash).toBe("#models");
});
