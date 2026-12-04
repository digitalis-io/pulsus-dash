/**
 * The alerts screens' strings (#528): `t` over `i18n/messages.alerts.ts`, a catalogue of its own so
 * it is in the alerts route chunks and not the initial bundle. A missing id is a type error.
 */
import { alertsMessages } from '../i18n/messages.alerts';

export type AlertsMessageId = keyof typeof alertsMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export function ta(
  id: AlertsMessageId,
  values?: Readonly<Record<string, string | number>>,
): string {
  const text: string = alertsMessages[id];
  if (values === undefined) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) => {
    const v = values[name];
    return v === undefined ? whole : String(v);
  });
}

/** Whether `id` is in the catalogue. */
export function hasAlertsMessage(id: string): id is AlertsMessageId {
  return Object.hasOwn(alertsMessages, id);
}
