---
name: create-workflow
description: Add a background workflow (scheduled, new-mail or job-driven) to a module with its own policy allow-list, durable jobs and a host-owned grant for model sends. Use when work must run without the user clicking each time.
---

# Create a workflow

A workflow is background work that acts as itself, never as the user. It is declared in the module's `ModuleRegistration`
(`src/application/module-registration.ts`) and gets authority only for what its allow-list names.

1. Declare it in `workflows`: `{ id, allowedActions, run(actions, input) }`. `allowedActions` are policy action names such as
   `mail_tag` or an MCP action (`mcpAction(server, tool)`); anything else is denied without a prompt. Background workflows never
   prompt a person: an allow-listed MCP action needs the host's approval from the workflow's grant (step 3, `src/application/policy.ts`). Keep the list as small as the task.
2. Start it from the module through `ModuleContext.workflows` (`run` now, or `schedule` with a period), only for the module's own
   workflow ids. For work that must survive the event page being suspended, register a job kind in `jobs` with the same
   `workflowId`: the shared `JobRunner` checkpoints after every batch and wakes on an alarm.
3. Unattended work needs the user's consent for its scope, whatever it does:
   - **Model sends and tags:** a host-owned grant (`WorkflowGrants` via `context.grants` from a trusted page request, see
     `skills/create-classifier/SKILL.md`) and every send through `background.runModels`, which rechecks the grant before each call.
     Never send mail to a model without a grant: the host refuses a model call from a workflow's actions anyway.
   - **Reading mail locally**: the host enforces it. In the background, `ModuleContext.mail` reads only the folders of your
     workflows' active grants (`MailScopeError` otherwise), checked before each read and again after it. A read under a page
     request's, view's or chat tool's live interactive `actions` (`{ actions }`, or `mailActingFor(mail, actions)`) is the user's own
     and is not limited. Semantic search (`ModuleContext.search`) is a page's only: in the background it answers `denied`.
   - **MCP calls**: name the servers in the grant (`mcpServers`), each as `{ server, fingerprint }` with the configuration
     fingerprint the user reviewed. Activation refuses a server whose fingerprint is another one now (`changed`), and the host approves
     a call only for that server and fingerprint while the grant is active; otherwise the call is refused (`unapproved`), nothing sent.
     The host offers modules no read of a server's fingerprint yet, so a module cannot ask for an MCP grant today.
4. Pass `actions` and the cancellation signal down to every guarded call, and create no authority of your own. On Clear all the
   host aborts and drains the module's work; check the signal before each effect.
5. Test the allow-list (an undeclared action is denied), a cancelled run, a restart in the middle of a job and the consent change
   that must stop it. `docs/architecture.md` lists the invariants the review checks.

A workflow that deletes, moves many messages or shares mail externally needs the steps in `AGENTS.md` first.
