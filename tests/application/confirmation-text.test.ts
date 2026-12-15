// A user-facing sentence must be true of the facts it sits beside (class viii): the MCP confirmation says the call "leaves this computer" only when the
// configured address is not on this computer.
import { describe, expect, it } from "vitest";
import { describeConfirmation } from "../../src/application";

const mcp = (origin: string | undefined) => describeConfirmation({ kind: "mcp", server: "s", tool: "t", args: {}, ...(origin === undefined ? {} : { origin }) } as never).lines.join("\n");

describe("describeConfirmation (mcp): where the call goes", () => {
  it("a remote address leaves this computer", () => {
    expect(mcp("https://crm.example.test/*")).toContain("The call leaves this computer for the address above.");
  });
  it.each(["http://localhost/*", "http://127.0.0.1/*", "http://[::1]/*"])("%s is on this computer, and the text says so", (origin) => {
    const text = mcp(origin);
    expect(text).not.toContain("leaves this computer");
    expect(text).toContain("which is on this computer");
  });
});
