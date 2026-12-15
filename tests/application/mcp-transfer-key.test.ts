// Class (xix): the default dedup key of an attachment transfer names the message by BOTH its Message-ID evidence and its fingerprint.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { defaultTransferKey } from "../../src/application";
import type { MailRef } from "../../src/domain";

const request = { server: "crm", tool: "upload", partName: "1.2" };
const ref = (over: Partial<MailRef> = {}): MailRef => ({ accountId: "acct", folderPath: "/Inbox", messageId: "m@x", fingerprint: "f1", lastNumericId: 1, ...over });

describe("defaultTransferKey", () => {
  it("copies of one message in two folders (same Message-ID and fingerprint) share the key; the numeric id and copies never matter", () => {
    expect(defaultTransferKey(ref(), request)).toBe(defaultTransferKey(ref({ folderPath: "/Archive", lastNumericId: 9, copies: 2 }), request));
  });

  it("another message with the same Message-ID but another fingerprint does not share it", () => {
    expect(defaultTransferKey(ref(), request)).not.toBe(defaultTransferKey(ref({ fingerprint: "f2" }), request));
  });

  it("a message with no Message-ID never shares a key with one that has one, even when the fingerprint is the same", () => {
    const { messageId: _drop, ...bare } = ref();
    expect(defaultTransferKey(bare as MailRef, request)).not.toBe(defaultTransferKey(ref(), request));
  });

  it("property: two refs share a key exactly when account, Message-ID presence and value, and fingerprint all agree", () => {
    const id = fc.option(fc.constantFrom("a", "b"), { nil: undefined });
    fc.assert(
      fc.property(id, id, fc.constantFrom("f1", "f2"), fc.constantFrom("f1", "f2"), (m1, m2, f1, f2) => {
        const mk = (m: string | undefined, f: string): MailRef => ({ accountId: "acct", folderPath: "/Inbox", ...(m === undefined ? {} : { messageId: m }), fingerprint: f, lastNumericId: 1 });
        const same = defaultTransferKey(mk(m1, f1), request) === defaultTransferKey(mk(m2, f2), request);
        expect(same).toBe(m1 === m2 && f1 === f2);
      }),
    );
  });
});
