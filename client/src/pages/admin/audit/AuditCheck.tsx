/** Whether the audit log is as it was written (ENT-017, #992): part after part from the oldest entry to the newest, up to the first fault, in the words of `pulsus-dash audit check`. */
import { useEffect, useRef, useState, type JSX } from 'react';
import type { AuditCheck } from '../../../api/audit';
import { isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import { formatDate, formatTime } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Section } from '../../../kit/Section';
import { StateEncoding } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import styles from './Audit.module.css';
import { reasonOf } from './auditText';
import { tau, type AuditTextId } from './words';

const NUMBER = new Intl.NumberFormat('en-GB');
/** Between two parts of this one somebody else's may have its turn. */
const BUSY_MS = 3_000;
const BUSY_MOST = 10;

/** The parts so far as one. */
export const joined = (all: AuditCheck | null, part: AuditCheck): AuditCheck => ({
  ...part,
  checked: (all?.checked ?? 0) + part.checked,
  ...Object.fromEntries(
    (['from', 'start', 'to', 'hash'] as const).flatMap((k) => {
      // The first that there is of its beginning, the last of its end.
      const v = k === 'from' || k === 'start' ? (all?.[k] ?? part[k]) : (part[k] ?? all?.[k]);
      return v === undefined ? [] : [[k, v]];
    }),
  ),
});

/** What was found, a sentence each. */
export function foundOf(c: AuditCheck, timeZone: string, isWhole: boolean): readonly string[] {
  const time = (at: string | number): string => {
    const ms = new Date(at).getTime();
    return `${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)}`;
  };
  const n =
    c.checked === 1 ? tau('check.entry') : tau('check.entries', { n: NUMBER.format(c.checked) });
  const span = { from: time(c.from ?? 0), to: time(c.to ?? 0), n };
  const b = c.broken;
  if (b !== undefined) {
    const at = time(b.at ?? 0);
    const why: AuditTextId =
      b.at === undefined
        ? 'check.gone'
        : b.why === 'gap' && b.after === undefined
          ? 'check.start'
          : `check.${b.why}`;
    return [
      tau(why, { at, after: time(Number(b.after ?? 0) / 1000) }),
      ...(c.checked === 0 ? [] : [tau('check.before', span)]),
    ];
  }
  if (!isWhole) return [c.checked === 0 ? tau('check.stoppedAtOnce') : tau('check.stopped', span)];
  return c.checked === 0
    ? [tau('check.none')]
    : [
        `${tau('check.sound', span)} ${tau(c.start === 'continues' ? 'check.continues' : 'check.first')}`,
      ];
}

type State =
  | { readonly is: 'running' | 'stopped' | 'done'; readonly all: AuditCheck | null }
  | { readonly is: 'failed'; readonly why: AuditTextId };

const whyOf = (e: unknown): AuditTextId =>
  reasonOf(e) === 'audit.check.busy'
    ? 'check.busy'
    : isApiError(e, 'invalid')
      ? 'check.again'
      : 'check.failed';

export function useAuditCheck(
  timeZone: string,
  show: (id: string) => void,
): { readonly button: JSX.Element; readonly result: JSX.Element | null } {
  const api = useApi();
  const [state, setState] = useState<State | null>(null);
  const running = useRef<AbortController | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(
    () => () => {
      running.current?.abort();
    },
    [],
  );
  const run = async (): Promise<void> => {
    const own = new AbortController();
    running.current?.abort();
    running.current = own;
    let all: AuditCheck | null = null;
    let waits = 0;
    setState({ is: 'running', all });
    try {
      const log = await api.audit();
      for (let isOn = true; isOn;) {
        try {
          all = joined(all, await log.check(all?.next, own.signal));
          waits = 0;
          isOn = all.next !== undefined;
        } catch (e) {
          if (all === null || whyOf(e) !== 'check.busy' || ++waits > BUSY_MOST) throw e;
          await new Promise((r) => setTimeout(r, BUSY_MS));
        }
        if (own.signal.aborted) return;
        setState({ is: isOn ? 'running' : 'done', all });
      }
    } catch (e) {
      if (!own.signal.aborted) setState({ is: 'failed', why: whyOf(e) });
    }
  };
  const isRunning = state?.is === 'running';
  const end = (next: State | null): void => {
    running.current?.abort();
    // The button that was pressed goes.
    button.current?.focus();
    setState(next);
  };
  const all = state === null || state.is === 'failed' ? null : state.all;
  const broken = all?.broken;
  const verdict = broken === undefined ? StateEncoding.ok : StateEncoding.failing;
  return {
    button: (
      <Button ref={button} variant="ghost" isPending={isRunning} onPress={() => void run()}>
        {tau('check')}
      </Button>
    ),
    result:
      state === null ? null : (
        <Section
          hue={3}
          title={tau('check.title')}
          isPadded
          aria-busy={isRunning}
          actions={
            <Button
              onPress={() => {
                end(isRunning ? { is: 'stopped', all } : null);
              }}
            >
              {tau(isRunning ? 'check.stop' : 'check.close')}
            </Button>
          }
        >
          <div className={cx(styles['check'])}>
            {isRunning && (
              <p>
                {all?.to === undefined
                  ? tau('check.begins')
                  : tau('check.at', {
                      n: tau('check.entries', { n: NUMBER.format(all.checked) }),
                      to: formatDate(Date.parse(all.to), timeZone),
                    })}
              </p>
            )}
            {/* Always there, so that its first words are read too; how far it is isn't read aloud. */}
            <div role="status">
              {state.is === 'failed' && <p>{tau(state.why)}</p>}
              {(state.is === 'done' || state.is === 'stopped') &&
                foundOf(all ?? { checked: 0 }, timeZone, state.is === 'done').map((s, i) =>
                  i > 0 || state.is === 'stopped' ? (
                    <p key={s}>{s}</p>
                  ) : (
                    <p key={s} className={cx(styles['verdict'], verdict.className)}>
                      <span aria-hidden="true">{verdict.glyph}</span>
                      <span>{s}</span>
                    </p>
                  ),
                )}
            </div>
            {broken?.id !== undefined && (
              <div className={cx(styles['does'])}>
                <Button
                  onPress={() => {
                    show(broken.id ?? '');
                  }}
                >
                  {tau('check.show')}
                </Button>
                {broken.after !== undefined && broken.why === 'gap' && (
                  <Button
                    onPress={() => {
                      show(broken.after ?? '');
                    }}
                  >
                    {tau('check.showBefore')}
                  </Button>
                )}
              </div>
            )}
            {state.is === 'done' && broken === undefined && all?.hash !== undefined && (
              <p className={cx(pages['muted'])}>{tau('check.hash', { hash: all.hash })}</p>
            )}
          </div>
        </Section>
      ),
  };
}
