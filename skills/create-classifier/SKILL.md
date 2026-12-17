---
name: create-classifier
description: Build or change an automatic classifier that labels new mail in chosen folders with an extension-owned tag, under a host-owned grant the user gives. Use when the user wants new messages sorted or flagged without clicking.
---

# Create a classifier

The reference is `src/reference/classification/` (per-account rules and user-defined tags). It is the one
reference module that sends mail to a model without a click, so it shows every rule unattended work must follow.

1. Define the labels with the user, with examples and counterexamples, and decide the scope (which folders, at most
   `CLASSIFIER_MAX_FOLDERS` in the reference) and what the tag means. Unattended background classification must be explicitly
   activated and have a defined scope.
2. Keep rule text and concrete tags user-configurable under Automation. Put the schema and prompt version in `prompts.ts`. Change the prompt version whenever the question or
   schema changes: it is part of the verdict cache key, so an old answer is never reused for a new question.
3. Declare a workflow with the smallest allow-list (`allowedActions: ["mail_tag"]` in the reference) and a job kind for it
   (`jobs`), and subscribe to new mail (`newMail`): each arrival is captured with the current grant and persisted as a job before
   any model work. Declare the tag or reserved namespace in `lifecycle.tagKeys` and bind exact tags to accounts in the host grant and remove what you tagged in `lifecycle.clearMailEffects`, from a ledger
   written before each tag, so "Clear all local data" can find every tag it may have to remove. Work through the ledger with
   `cleanupChunks`, check `options.signal` before each removal and each ledger delete, delete an entry once its tag is removed and
   leave unfinished ones in place, so every attempt makes durable progress. A hook that fails counts as one tag left; one still
   running at the clear's 30 s deadline ends the clear as `cleanup_cut_off`, with nothing deleted: the user retries, or runs a
   freshly ticked `leaveTags` clear, which skips the hook.
4. Consent is the host's, not the module's: the settings section asks for the tag permissions in the click, then sends a request
   whose handler calls `context.grants` (`WorkflowGrants` in `src/application/workflow-grants.ts`). The host mints the approval,
   checks the model, permissions and folders, and switches the grant off when a dependency goes away. Every send goes through
   `background.runModels`, which re-checks the grant before each call. Do not keep your own consent record.
5. Test the arrival, the job, a cache hit (no model call), a revoked grant, a changed model and Clear all, like
   `tests/reference/classification/`. Real new-mail behaviour is a manual check (MV-2 in `docs/compatibility.md`).

Moving or deleting classified mail is destructive: follow `AGENTS.md` before you add it.
