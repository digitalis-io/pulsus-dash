/** The editor's side cards (#528 §4.2): a stub until the editor lands. */
import type { JSX } from 'react';

export function NotificationsCard(p: {
  readonly notify: boolean;
  readonly onNotify: (on: boolean) => void;
}): JSX.Element | null {
  void p;
  return null;
}
