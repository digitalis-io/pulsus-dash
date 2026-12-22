/** The routing screen's strings (#764): `t` over `i18n/messages.routing.ts`, loaded with it. */
import { routingMessages } from '../../i18n/messages.routing';

export type RoutingMessageId = keyof typeof routingMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export function tr(
  id: RoutingMessageId,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return routingMessages[id].replace(/\{(\w+)\}/g, (whole, k: string) =>
    String(values[k] ?? whole),
  );
}
