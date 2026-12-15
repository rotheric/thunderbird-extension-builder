import type { AlarmsPort, MailAccess, MailActions, MailIdentityResolver, MailOpener, McpClient, UserConfirmation } from "../domain";

export class PortUnavailableError extends Error {
  constructor(port: string) {
    super(`${port} has no implementation wired yet`);
    this.name = "PortUnavailableError";
  }
}

const unavailable = (port: string) => (): never => {
  throw new PortUnavailableError(port);
};

/**
 * Stand-ins for ports a test does not supply (the composition wires the real McpClient since S8; the mail stand-ins remain for tests). Every call rejects with `PortUnavailableError`;
 * nothing is silently ignored.
 */
export const unavailableMailAccess = (): MailAccess => ({
  listFolders: async () => unavailable("MailAccess")(),
  search: async () => unavailable("MailAccess")(),
  read: async () => unavailable("MailAccess")(),
  listAttachments: async () => unavailable("MailAccess")(),
  getAttachment: async () => unavailable("MailAccess")(),
});

export const unavailableMailActions = (): MailActions => ({
  addTag: async () => unavailable("MailActions")(),
  removeTag: async () => unavailable("MailActions")(),
  move: async () => unavailable("MailActions")(),
  createFolder: async () => unavailable("MailActions")(),
});

export const unavailableMailOpener = (): MailOpener => ({ open: async () => unavailable("MailOpener")(), showTagFolder: async () => unavailable("MailOpener")() });

export const unavailableIdentityResolver = (): MailIdentityResolver => ({ resolve: async () => unavailable("MailIdentityResolver")() });

export const unavailableMcpClient = (): McpClient => ({
  listTools: async () => unavailable("McpClient")(),
  callTool: async () => unavailable("McpClient")(),
  bind: async () => unavailable("McpClient")(),
});

/**
 * `AlarmsPort` for a host without `browser.alarms` (permission missing or API absent). Start-up must survive that,
 * so listening is a no-op; reading reports nothing scheduled; anything that would create or clear an alarm
 * rejects with `PortUnavailableError`, so a caller that asks for a schedule hears that it cannot have one.
 */
export const unavailableAlarms = (): AlarmsPort => ({
  get: async () => undefined,
  create: async () => unavailable("AlarmsPort")(),
  clear: async () => unavailable("AlarmsPort")(),
  onAlarm: () => {},
});

/** Until a confirmation UI exists (S7, S14) every confirmation is declined: policy fails closed. */
export const declineAllConfirmation: UserConfirmation = { confirm: async () => false };
