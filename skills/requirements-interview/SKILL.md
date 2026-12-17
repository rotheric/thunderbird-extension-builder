---
name: requirements-interview
description: Interview a possibly non-technical user about the Thunderbird extension they want before substantial implementation, then build, verify and deliver the XPI. Use when a request is not yet precise about outcome, presentation, triggers, autonomy, data scope, providers or MCP.
---

# Requirements interview

Interview the user before you change much. Assume they may not know what a Thunderbird extension can show, which models or
servers they can use, or what an option costs them in privacy and effort. You build in your own environment; the user receives an
XPI and instructions. Keep notes of every decision as you go.

## One question at a time

Ask focused questions one at a time and wait for the answer. Start with what the user wants to achieve, not with technology. Use
plain words, offer two or three concrete options when an open question would stall them, and say which option you recommend and
why. A long questionnaire makes a non-technical user guess; one clear question gets a real answer.

## Summarize decisions without re-asking

After a few answers, summarize what has been decided in short numbered points and ask only whether the summary is right. Never re-ask
about something the user already answered; if an earlier answer turns out to conflict with a later one, quote both and ask
which holds. Keep the summary up to date and show the final one before you build.

## Outcome, examples and counterexamples

Establish the outcome the user wants (for example, "see at a glance which new mails need me today") and collect real examples of
mail it should handle and counterexamples it must not catch, described or forwarded as synthetic copies, never real personal data in
the repository. For a filter or classifier, pin down the meaning of each label in one sentence each, and agree on the workflow
around it: what happens after a message is labelled.

## Show the UI catalogue

Open `docs/ui-catalog.md` and show the user the images of the options that fit, with their captions: a screenshot is the reference
extension itself, a conceptual illustration is a sketch of a host feature. Present alternatives side by side, such as native tag
folders (Thunderbird's own list, but tags sync to the server) versus an extension-owned result list (ranked, no metadata change),
or a Space versus a toolbar popup, instead of abstract terms.

## Presentation, triggers, autonomy, data scope, providers and MCP

Ask where results should appear (Space, toolbar popup, inline panel, tag folder, result list), what starts the work (a click, new
mail, a schedule), how much may happen without asking (suggest only, tag, move), which accounts and folders are in the data scope,
which model provider to use (local Ollama, an OpenAI-compatible server, OpenAI, Anthropic) and whether an MCP server is involved
and what it may receive. Use `docs/capabilities.md` to say what each provider can do.

## Runtime-configurable versus fixed

For each choice, ask whether the user wants to change it later in the settings page or whether it can be fixed in the source.
Fixed choices make a smaller, simpler extension: no settings section, no stored option, fewer states to test. Runtime options need
a settings section and validation. Say that a fixed choice can still be changed by asking an agent for a new build.

## Tradeoffs

Explain the consequential tradeoffs in plain language before the user decides: a cloud model receives the mail text it is asked
about; tags on IMAP accounts are stored on the server and seen by other clients; automatic deletion can lose mail for good; uploads
to an MCP server leave the computer; an Experiment gets unrestricted access to Thunderbird and may break with an update; an
unsigned XPI is installed from file, and its lifetime and updates depend on whoever maintains the fork (see `docs/experiments.md`
and `docs/build-and-distribution.md`).

## The simplest design

Prefer the simplest design that satisfies what the user asked. They do not have to keep the demo modules, the onboarding wizard,
the settings page or the default architecture: remove what they do not need (`docs/customization.md` shows how to remove a
module) and do not add configuration, abstractions or modules they did not ask for. Smaller extensions are easier to review.

## Possible versus verified

Distinguish clearly what is technically possible from what has been verified. `docs/compatibility.md` records what was observed in
a real Thunderbird and what is still on the manual checklist; for example, OAuth sign-in to a real MCP authorization server is not
yet verified. Never tell the user a behaviour works in Thunderbird because the unit tests pass: tests run without Thunderbird.

## Approval for destructive automation and Experiments

Before adding automatic deletion, mass moves, external sharing or a privileged Experiment, follow the destructive-operations
section of `AGENTS.md` and `docs/experiments.md`: explain the risk, offer the reversible or supported alternative, and get the
user's explicit approval of the exact scope, trigger, exclusions and permanence. Write down the approval in your summary and the code.

## XPI delivery with install instructions and limitations

When the decisions are clear, implement, run the checks in `skills/build-and-verify/SKILL.md`, and build the XPI with
`npm run package`. Give the user the file from `dist/`, short install instructions (Add-ons Manager, gear menu, Install Add-on From
File), the permissions it will ask for, the known limitations, and every behaviour you could not verify in a real Thunderbird.

This skill describes how you should behave. It does not provide a chat UI, a simulator or a hosted service.
