# Fixtures

Small synthetic mail cases for manual checks in a disposable Thunderbird profile (the manual checklist in `docs/manual-verification.md`)
and for interview examples. Every address and message is invented and uses reserved example domains; never add real mail here.

| File | Case |
|---|---|
| `fixtures/mail/attention-contract.eml` | Requires attention: a deadline that asks the user to act. |
| `fixtures/mail/newsletter.eml` | Does not require attention: a subscribed newsletter. |
| `fixtures/mail/invoice-overdue.eml` | Requires attention; also a semantic-search target for "unpaid invoices". |
| `fixtures/mail/deletion-counterexample.eml` | A counterexample for an automatic-deletion rule on newsletters: it mentions newsletters but must be kept. |

Import them by dragging the files into a local folder of a throwaway account, or by copying them into a local mail folder of the
disposable profile. The unit tests use their own in-code doubles, not these files.
