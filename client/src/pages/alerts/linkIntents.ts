/**
 * The rule editor's pin and detach (#528 §4.3, #627 §4.3; ALR-101). A pin, to an existing chart or
 * a new one, goes through the pin route (`pinAlertRuleLink`): the server checks the board, adds a
 * new chart and answers the link's state, so a pin to a chart of another query reads drifted from
 * its first answer. A detach saves `links` only (`applyIntent`). A 409 retries on the rule as it is
 * now, at most three more rounds. A pin's refusal says why (`pinRefusal`); a pin whose answer was
 * lost is never sent again: the rule is read again instead, so the Boards card shows the link if it
 * was made.
 */
import { applyIntent, pinBody, pinRefusal, type LinkIntent } from '../../alerts/links/pin';
import { ta, type AlertsMessageId } from '../../alerts/t';
import type { Api } from '../../api/Api';
import { isApiError, RuleConflictError, RuleManagedError, type AlertRule } from '../../api/types';

/**
 * What the Boards card says after a pin or detach. `checking`: a pin whose answer was lost and
 * whose rule could not be read again; the outcome is unresolved (review r1 #1) until a read of the
 * rule (`since` after it) becomes the head, and no pin or detach runs meanwhile.
 */
export type LinkNotice = {
  readonly text: string;
  readonly again?: LinkIntent;
  readonly checking?: { readonly since: number };
} | null;

export interface LinkIntentDeps {
  readonly api: Api;
  readonly tenant: string;
  /** The rule's head now. */
  readonly head: AlertRule;
  /** A saved rule as the head; with `reset` the draft too. */
  readonly accept: (r: AlertRule, reset: boolean) => void;
  /** A write refused as managed (T11-019): the editor locks and reads the rule again. */
  readonly refusedManaged: () => void;
  /** What a managed refusal says. */
  readonly managedText: () => string;
  readonly announce: (text: string) => void;
  readonly invalidate: (key: readonly unknown[]) => void;
}

/** The answers a request got from the server: anything else may have been applied. */
const ANSWERED = new Set(['invalid', 'notFound', 'forbidden', 'scopeDenied', 'conflict', 'busy']);

function failedText(e: unknown): string {
  return ta('alerts.editor.failed', { message: e instanceof Error ? e.message : String(e) });
}

/** Runs a pin or detach on `d.head`; the notice the Boards card shows after it (null: none). */
export async function runLinkIntent(
  d: LinkIntentDeps,
  intent: LinkIntent,
  boardTitle: string,
): Promise<LinkNotice> {
  let cur = d.head;
  try {
    for (let round = 0; round < 4; round++) {
      try {
        if (intent.kind === 'pin') {
          const r = await d.api.pinAlertRuleLink(
            cur.uid,
            cur.etag,
            pinBody(cur.spec, intent.target),
          );
          d.accept(r.rule, true);
          const isNew = 'newPanel' in intent.target;
          d.announce(
            ta(isNew ? 'alerts.boards.pinnedNew' : 'alerts.boards.pinned', { board: boardTitle }),
          );
          if (isNew) {
            // The board has a new version with the new chart.
            d.invalidate(['board', d.tenant, intent.target.board]);
            d.invalidate(['boards']);
          }
          return null;
        }
        const a = applyIntent(cur.spec, intent);
        if (!a.ok) return { text: ta('alerts.boards.alreadyDetached') };
        const s = await d.api.saveAlertRule(cur.uid, cur.etag, a.spec);
        d.accept(s.rule, true);
        const links = s.rule.spec.links ?? [];
        d.announce(
          intent.kind === 'detach'
            ? `${ta('alerts.boards.detached', { board: boardTitle })}${links.length === 0 ? ` · ${ta('alerts.boards.standalone')}` : ''}`
            : ta('alerts.boards.detachedAll'),
        );
        return null;
      } catch (e) {
        if (e instanceof RuleConflictError) {
          cur = e.current;
          d.accept(cur, true);
          continue;
        }
        const reason = intent.kind === 'pin' ? pinRefusal(e) : null;
        if (reason === null) throw e;
        if (reason === 'done') return { text: ta('alerts.boards.alreadyPinned') };
        const text = ta(`alerts.boards.reason.${reason}` as AlertsMessageId);
        return round === 0
          ? { text }
          : { text: ta('alerts.boards.changed', { reason: text }), again: intent };
      }
    }
    // Every round met a newer version: nothing was saved (review r1 #8).
    return { text: ta('alerts.boards.notSaved'), again: intent };
  } catch (e) {
    if (e instanceof RuleManagedError) {
      d.refusedManaged();
      return { text: d.managedText() };
    }
    if (intent.kind === 'pin' && !(isApiError(e) && ANSWERED.has(e.kind))) {
      // The answer was lost: the pin may have been made. Read the rule again, never pin again.
      if ('newPanel' in intent.target) {
        // The board may have a new version with the new chart (review r1 #2).
        d.invalidate(['board', d.tenant, intent.target.board]);
        d.invalidate(['boards']);
      }
      const since = Date.now();
      try {
        d.accept(await d.api.getAlertRule(cur.uid), true);
      } catch {
        // The read failed too: unresolved until a read succeeds (the editor's Read again, or a
        // refresh of the rule's query), never pinned again.
        return { text: ta('alerts.boards.pinChecking'), checking: { since } };
      }
      return { text: ta('alerts.boards.pinUnknown') };
    }
    return { text: failedText(e) };
  }
}
