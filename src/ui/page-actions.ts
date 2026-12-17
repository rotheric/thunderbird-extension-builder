import { mcpFromForm, mcpToolsOf, modelConfigFromForm, type OnboardingFlow, type SaveOutcome, type TestOutcome } from "../application";
import type { PageComposition } from "../composition";
import type { JobStatus } from "../domain";
import type { RefreshNotice, SettingsActions } from "./settings-view";
import type { WizardActions } from "./onboarding-view";

// The page's actions over a page-role composition. Each endpoint action returns the promise of the `EndpointSetup` call directly,
// with nothing before it: the call makes its `permissions.request` synchronously, in the click's user gesture (AC-PERM-1).
// Everything else (saving, testing, discovering and signing in to endpoints, starting and controlling jobs, clearing, completing the wizard) is
// done by the background: a page performs no endpoint network I/O and no credential or configuration write (E3'), and sends one trusted message.

const invalid = (message: string): Promise<SaveOutcome & TestOutcome> => Promise.resolve({ status: "invalid", message });

export function createWizardActions(app: PageComposition, flow: OnboardingFlow): WizardActions {
  return {
    saveModel: (role, form) => {
      const parsed = modelConfigFromForm(form);
      return parsed.ok ? app.setup.saveModel(role, parsed.config) : invalid(parsed.message);
    },
    testModel: (role, form) => {
      const parsed = modelConfigFromForm(form);
      return parsed.ok ? app.setup.testModel(role, parsed.config) : invalid(parsed.message);
    },
    loadMail: () => flow.loadMail(),
    allowMail: () => flow.allowMail(),
    confirm: (snapshot) => flow.confirm(app.guarded.interactive(), snapshot),
    capabilitiesOf: (provider) => app.models.capabilitiesOf(provider),
  };
}

export function createSettingsActions(app: PageComposition, options: { openOnboarding: () => Promise<void>; refresh: (affected?: readonly string[], notice?: RefreshNotice) => void }): SettingsActions {
  return {
    saveModel: (role, form) => {
      const parsed = modelConfigFromForm(form);
      return parsed.ok ? app.setup.saveModel(role, parsed.config) : invalid(parsed.message);
    },
    testModel: (role, form) => {
      const parsed = modelConfigFromForm(form);
      return parsed.ok ? app.setup.testModel(role, parsed.config) : invalid(parsed.message);
    },
    removeModel: (role, expected) => app.setup.removeModel(role, expected),
    resetModelOverrides: (role, expected, kept) => app.setup.resetModelOverrides(role, expected, kept),
    // Each of these acts on the server THE FORM describes: the background saves what was submitted, then tests, discovers or signs in.
    saveMcp: (form) => {
      const { config, secrets } = mcpFromForm(form);
      return app.setup.saveMcp(config, secrets);
    },
    testMcp: (form) => {
      const { config, secrets } = mcpFromForm(form);
      return app.setup.saveAndTestMcp(config, secrets);
    },
    discoverMcp: (form) => {
      const { config, secrets } = mcpFromForm(form);
      return app.setup.discoverMcp(config, secrets === undefined ? {} : { secrets });
    },
    authorizeMcp: (form, options) => {
      const { config, secrets } = mcpFromForm(form);
      return app.setup.authorizeMcp(config, secrets, options);
    },
    setMcpTools: (id, change, revision) => app.setup.setMcpTools(id, change, revision),
    // The Retry of an unavailable tool list: ONE snapshot, nothing of the server's form. A rejection (the background did not answer) stays "unavailable".
    loadMcpTools: async (id) => {
      const snap = await app.setup.mcpSnapshot(id);
      return snap === undefined ? undefined : mcpToolsOf(snap);
    },
    disconnectMcp: (id, revision) => app.setup.disconnectMcp(id, revision),
    removeMcp: (id, revision) => app.setup.removeMcp(id, revision),
    // Each control carries the status the page displayed for the job: the background leaves a job that another tab moved to another stage meanwhile.
    // Each resolves with what the background did (`applied`, `stale`, `gone`): the page says "Done." only for `applied`.
    pauseJob: async (id, expect) => (await app.link.jobAction("pause", id, expect as JobStatus)).outcome,
    resumeJob: async (id, expect) => (await app.link.jobAction("resume", id, expect as JobStatus)).outcome,
    cancelJob: async (id, expect) => (await app.link.jobAction("cancel", id, expect as JobStatus)).outcome,
    rebuildJob: async (id, expect) => (await app.link.jobAction("rebuild", id, expect as JobStatus)).outcome,
    clearIndex: () => app.link.clearIndex(),
    removeOldIndex: (expect) => app.link.removeOldIndex(expect),
    clearAll: ({ force, confirmed, leaveTags }) => app.link.clearAll({ confirmed, force, ...(leaveTags ? { leaveTags } : {}) }),
    rerunOnboarding: options.openOnboarding,
    allowMail: () => app.requestReadAccess(),
    refresh: options.refresh,
  };
}
