import type { AlarmsPort, UserConfirmation } from "../domain";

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
