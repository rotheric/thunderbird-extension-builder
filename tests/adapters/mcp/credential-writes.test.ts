// AC-MCP-5 / AC-MCP-6: an OAuth write that is stale when it commits must not bring back what a Disconnect deleted or what a
// newer configuration replaced. Credential writes and `McpService`'s deletion share one per-server lock in the credential store.
import { describe, expect, it } from "vitest";
import { TbasOAuthProvider } from "../../../src/adapters/mcp/oauth";
import { MCP_CREDENTIALS_PREFIX, createMcpCredentialStore } from "../../../src/application";
import { McpError, type McpServerConfig } from "../../../src/domain";
import { MemorySettingsStorage } from "../../doubles/settings-storage";
import { noWebAuth } from "./harness";

const CONFIG: McpServerConfig = { id: "a", name: "A", url: "https://a.example/mcp", auth: { kind: "oauth" }, enabledTools: [] };
const KEY = MCP_CREDENTIALS_PREFIX + "a";

/** A storage whose next read of the credential record answers what the record held when it was asked, but only once released. */
class SlowReadStorage extends MemorySettingsStorage {
  #hold: Promise<void> | undefined;
  #reached: (() => void) | undefined;
  holdNextRead(): { reached: Promise<void>; release: () => void } {
    let release!: () => void;
    this.#hold = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (this.#reached = r));
    return { reached, release };
  }
  override async get(key: string): Promise<unknown> {
    const value = await super.get(key);
    if (key === KEY && this.#hold) {
      const hold = this.#hold;
      this.#hold = undefined;
      this.#reached?.();
      await hold;
    }
    return value;
  }
}

const OLD = { oauth: { tokens: { access_token: "old-access-token", token_type: "Bearer" } } };

function provider(storage: MemorySettingsStorage, assertCurrent: () => Promise<void> = async () => undefined) {
  const credentials = createMcpCredentialStore(storage);
  return { credentials, provider: new TbasOAuthProvider({ config: CONFIG, credentials, webAuth: noWebAuth, redirectUrl: "https://tbas.test/redirect", interactive: false, assertCurrent }) };
}

describe("a stale OAuth write", () => {
  it("a Disconnect that begins while the write's read is pending leaves the credentials deleted", async () => {
    const storage = new SlowReadStorage();
    const w = provider(storage);
    await w.credentials.set("a", OLD);
    const held = storage.holdNextRead();
    const saving = w.provider.saveTokens({ access_token: "fresh-access-token", token_type: "Bearer" });
    await held.reached; // the save has read the old record and is about to write
    const deleting = w.credentials.delete("a"); // Disconnect
    held.release();
    await Promise.all([saving.catch(() => undefined), deleting]);
    expect(await storage.get(KEY)).toBeUndefined();
    expect(await w.credentials.get("a")).toBeUndefined();
  });

  it("a connection superseded while the write's read is pending drops the write: the stored record is unchanged", async () => {
    const storage = new SlowReadStorage();
    let current = true;
    const w = provider(storage, async () => {
      if (!current) throw new McpError({ kind: "connect_failed", server: "a", code: "superseded", delivery: "no", message: "superseded" });
    });
    await w.credentials.set("a", OLD);
    const held = storage.holdNextRead();
    const saving = w.provider.saveTokens({ access_token: "fresh-access-token", token_type: "Bearer" }).then(() => undefined, (e: unknown) => e);
    await held.reached;
    current = false; // the configuration changed (or the connection was closed) while the read was pending
    held.release();
    expect(await saving).toMatchObject({ code: "superseded" });
    expect(await storage.get(KEY)).toEqual(OLD);
  });

  it("a write issued after the Disconnect is dropped too", async () => {
    const storage = new SlowReadStorage();
    let current = true;
    const w = provider(storage, async () => {
      if (!current) throw new McpError({ kind: "connect_failed", server: "a", code: "superseded", delivery: "no", message: "superseded" });
    });
    await w.credentials.set("a", OLD);
    current = false;
    await w.credentials.delete("a");
    await expect(w.provider.saveTokens({ access_token: "late-token-1234", token_type: "Bearer" })).rejects.toMatchObject({ code: "superseded" });
    expect(await storage.get(KEY)).toBeUndefined();
  });
});

describe("the credential store's per-server lock", () => {
  it("set, update and delete of one server run one at a time in call order, also across two stores over the same storage", async () => {
    const storage = new MemorySettingsStorage();
    const one = createMcpCredentialStore(storage);
    const two = createMcpCredentialStore(storage);
    const order: string[] = [];
    await Promise.all([
      one.update("a", async (cur) => {
        order.push(`update-start:${JSON.stringify(cur)}`);
        await new Promise((r) => setTimeout(r, 20));
        order.push("update-end");
        return { bearer: "from-update-1234" };
      }),
      two.delete("a").then(() => order.push("delete")),
      one.set("a", { bearer: "from-set-12345" }).then(() => order.push("set")),
    ]);
    expect(order).toEqual(["update-start:undefined", "update-end", "delete", "set"]);
    expect(await one.get("a")).toEqual({ bearer: "from-set-12345" });
  });

  it("an update that returns undefined or throws leaves the record as it was, and the lock is released", async () => {
    const storage = new MemorySettingsStorage();
    const store = createMcpCredentialStore(storage);
    await store.set("a", { bearer: "kept-token-123" });
    await store.update("a", () => undefined);
    await expect(store.update("a", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await store.get("a")).toEqual({ bearer: "kept-token-123" });
    await store.set("a", { bearer: "next-token-1234" });
    expect(await store.get("a")).toEqual({ bearer: "next-token-1234" });
  });
});
