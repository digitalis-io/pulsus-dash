/**
 * A previewed payload drawn as its receiver would show it (#709 §4.3): Slack's title and mrkdwn
 * sections, the email's headers with its HTML (`EmailHtml`) and text, the webhook's JSON, the
 * push's body with its length out of 178. Raw shows the exact bytes. No HTML string reaches the
 * DOM.
 */
import { Fragment, type JSX, type ReactNode } from 'react';
import { mrkdwn, unescapeSlack, type MrkdwnNode } from '../../alerts/mrkdwn';
import { ta } from '../../alerts/t';
import type { PreviewPayload } from '../../api/types';
import { cx } from '../../kit/cx';
import { classifyUrl } from '../../security/sanitise/url';
import { StateEncoding } from '../../theme/stateEncoding';
import { EmailHtml } from './EmailHtml';
import styles from './NotificationPreviewDrawer.module.css';

/** The longest push body (#630). */
const PUSH_MAX = 178;

function node(n: MrkdwnNode, key: number): ReactNode {
  switch (n.kind) {
    case 'text':
      return n.text;
    case 'br':
      return <br key={key} />;
    case 'bold':
      return <strong key={key}>{n.children.map(node)}</strong>;
    case 'italic':
      return <em key={key}>{n.children.map(node)}</em>;
    case 'strike':
      return <s key={key}>{n.children.map(node)}</s>;
    case 'code':
      return <code key={key}>{n.text}</code>;
    case 'pre':
      return <pre key={key}>{n.text}</pre>;
    case 'link': {
      const u = classifyUrl(n.href, window.location.origin);
      return u.kind === 'rejected' ? (
        <Fragment key={key}>{n.text}</Fragment>
      ) : (
        <a key={key} href={u.href} target="_blank" rel="noopener noreferrer">
          {n.text}
        </a>
      );
    }
  }
}

interface SlackBody {
  readonly text?: string;
  readonly attachments?: readonly {
    readonly color?: string;
    readonly blocks?: readonly { readonly text?: { readonly text?: string } }[];
  }[];
}

function Slack({ raw }: { readonly raw: string }): JSX.Element {
  let b: SlackBody = {};
  try {
    b = JSON.parse(raw) as SlackBody;
  } catch {
    return <pre className={cx(styles['raw'])}>{raw}</pre>;
  }
  const att = b.attachments?.[0];
  // The attachment's state colour, as a token: a resolved title starts with its check mark.
  const colour = (b.text ?? '').startsWith('✓') ? 'ok' : 'failing';
  return (
    <div className={cx(styles['slack'], StateEncoding[colour].className)} data-colour={colour}>
      <p className={cx(styles['slackTitle'])} data-slack-title="">
        {unescapeSlack(b.text ?? '')}
      </p>
      {(att?.blocks ?? []).map((bl, i) => (
        <p key={i} className={cx(styles['slackSection'])}>
          {mrkdwn(bl.text?.text ?? '').map(node)}
        </p>
      ))}
    </div>
  );
}

function Email({ p }: { readonly p: Extract<PreviewPayload, { kind: 'email' }> }): JSX.Element {
  const v = p.view;
  return (
    <div className={cx(styles['email'])}>
      <dl className={cx(styles['headers'])}>
        <dt>{ta('alerts.notifyPreview.subject')}</dt>
        <dd data-email-subject="">{v.subject}</dd>
        <dt>{ta('alerts.notifyPreview.from')}</dt>
        <dd>{v.from}</dd>
        <dt>{ta('alerts.notifyPreview.to')}</dt>
        <dd data-email-to="">{v.to.join(', ')}</dd>
        {v.cc.length > 0 && (
          <>
            <dt>{ta('alerts.notifyPreview.cc')}</dt>
            <dd>{v.cc.join(', ')}</dd>
          </>
        )}
      </dl>
      {v.html !== '' && <EmailHtml html={v.html} className={cx(styles['emailHtml'])} />}
      <pre className={cx(styles['raw'])}>{v.text}</pre>
    </div>
  );
}

function pretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** The payload as its receiver shows it (`raw` false) or its exact bytes. */
export function PreviewPayloadView(p: {
  readonly payload: PreviewPayload;
  readonly raw: boolean;
}): JSX.Element {
  const pl = p.payload;
  if (p.raw) return <pre className={cx(styles['raw'])}>{pl.raw}</pre>;
  switch (pl.kind) {
    case 'slack':
      return <Slack raw={pl.raw} />;
    case 'email':
      return <Email p={pl} />;
    case 'push':
      return (
        <div className={cx(styles['push'])}>
          <p>{pl.view.body}</p>
          <p className={cx(styles['muted'])}>
            {ta('alerts.notifyPreview.pushLength', {
              n: Array.from(pl.view.body).length,
              max: PUSH_MAX,
            })}
          </p>
        </div>
      );
    default:
      return <pre className={cx(styles['raw'])}>{pretty(pl.raw)}</pre>;
  }
}
