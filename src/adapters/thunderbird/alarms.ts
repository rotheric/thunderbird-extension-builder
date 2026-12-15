import type { AlarmInfo, AlarmsPort } from "../../domain";

interface BrowserAlarm {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number | undefined;
}

/** The slice of `browser.alarms` used here; @types/thunderbird-webext-browser does not declare the namespace. */
export interface AlarmsApi {
  get(name: string): Promise<BrowserAlarm | undefined>;
  create(name: string, info: { periodInMinutes?: number; delayInMinutes?: number }): void | Promise<void>;
  clear(name: string): Promise<boolean>;
  onAlarm: { addListener(listener: (alarm: BrowserAlarm) => void): void };
}

const toInfo = (a: BrowserAlarm): AlarmInfo => ({
  name: a.name,
  scheduledTime: a.scheduledTime,
  ...(a.periodInMinutes === undefined ? {} : { periodInMinutes: a.periodInMinutes }),
});

/** `AlarmsPort` over `browser.alarms` (permission `alarms`; see the Permission table). `api` is injectable for tests. */
export function createBrowserAlarms(api: AlarmsApi | undefined = (globalThis as unknown as { browser?: { alarms?: AlarmsApi } }).browser?.alarms): AlarmsPort {
  if (!api) throw new Error("browser.alarms is not available (the `alarms` permission is missing from the manifest?)");
  return {
    get: async (name) => {
      const alarm = await api.get(name);
      return alarm ? toInfo(alarm) : undefined;
    },
    create: async (name, info) => {
      await api.create(name, info);
    },
    clear: (name) => api.clear(name),
    onAlarm: (listener) => api.onAlarm.addListener((alarm) => listener(alarm.name)),
  };
}
