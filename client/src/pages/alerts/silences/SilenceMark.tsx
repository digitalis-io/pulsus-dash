/**
 * The mark in the header while alerts are silenced (ALR-077): how many silences hold, what is about to end, and those that can't be
 * read. It leads to the list. The message after a save or an end is here too, since the mark is on every page. Loaded by itself,
 * after the page.
 */
import { useEffect, useRef, type JSX } from 'react';
import { Focusable } from 'react-aria-components';
import { Link } from 'react-router';
import { useActs } from '../../../alerts/silences/acts';
import { useNow, useSilences } from '../../../alerts/silences/reads';
import { say, useSaid } from '../../../alerts/silences/said';
import { isSoon } from '../../../alerts/silences/soon';
import { tn, ts } from '../../../alerts/silences/t';
import { longText } from '../../../alerts/silences/words';
import { useCan } from '../../../app/can';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Tooltip } from '../../../kit/Tooltip';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import styles from './Mark.module.css';

/** The pages that say it themselves. */
const OWN = ['silences', 'silenceNew', 'silenceEdit'];
/** So many are named in the tooltip. */
const NAMED = 8;
const SAID_MS = 9_000;

/** The message, over the lower edge of the window; it stays while the pointer or the focus is on it. */
function SaidMessage(): JSX.Element {
  const said = useSaid();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (said === null) return undefined;
    let id = 0;
    const wait = (): void => {
      id = window.setTimeout(() => {
        if (box.current?.matches(':hover, :focus-within') === true) wait();
        else say(null);
      }, SAID_MS);
    };
    wait();
    return () => {
      window.clearTimeout(id);
    };
  }, [said]);
  return (
    <div ref={box} className={cx(styles['said'])} role="status">
      {said !== null && (
        <div className={cx(styles['message'])} data-silence-said="">
          <Icon name="bell-off" />
          <span>{said.text}</span>
          {said.act !== undefined && (
            <Button
              onPress={() => {
                say(null);
                said.act?.run();
              }}
            >
              {said.act.label}
            </Button>
          )}
          <Button
            variant="ghost"
            className={cx(styles['closeSaid'])}
            aria-label={ts('said.close')}
            onPress={() => {
              say(null);
            }}
          >
            <Icon name="x" />
          </Button>
        </div>
      )}
    </div>
  );
}

function Mark(): JSX.Element | null {
  const { tenant } = useShellRoute();
  const { search } = useTimeContext();
  const now = useNow();
  const may = useCan('alert.silence');
  const acts = useActs();
  const { data } = useSilences('now');
  const on = (data ?? []).filter((s) => s.state === 'active' && (s.window?.end ?? 0) > now);
  const unread = (data ?? []).filter((s) => s.state === 'unreadable').length;
  if (on.length === 0 && unread === 0) return null;
  on.sort((a, b) => (a.window?.end ?? 0) - (b.window?.end ?? 0));
  const left = (end: number | undefined): string => longText((end ?? now) - now);
  const lines = on
    .slice(0, NAMED)
    .map((s) => tn('mark.line', s.muting, { reason: s.reason, time: left(s.window?.end) }));
  if (on.length > NAMED) lines.push(ts('scope.more', { n: on.length - NAMED }));
  if (unread > 0) lines.push(tn('list.unreadable', unread));
  const soon = on.filter((s) => isSoon(s, now));
  const [first] = soon;
  const text = tn('mark.on', on.length);
  return (
    <div className={cx(styles['mark'])} data-silence-mark="">
      <Tooltip label={lines.join('\n')} placement="bottom end" wide>
        <Focusable>
          <Link
            to={{
              pathname: `/t/${tenant}/alerts/silences`,
              search: contextSearchString(search),
            }}
            className={cx(styles['link'])}
            aria-label={text}
          >
            <Icon name="bell-off" className={cx(styles['bell'])} />
            <span>
              <b>{on.length}</b>
              <span className={cx(styles['word'])}>{text.replace(/^\d+/, '')}</span>
            </span>
          </Link>
        </Focusable>
      </Tooltip>
      {unread > 0 && (
        <span className={cx(styles['soon'], StateEncoding.degraded.className)}>
          {ts('mark.unreadable', { n: unread })}
        </span>
      )}
      {first !== undefined && (
        <span className={cx(styles['soon'], StateEncoding.degraded.className)}>
          <span title={first.reason}>
            <span className={cx(styles['word'])}>
              {tn('mark.soon', soon.length, { time: '' }).trimEnd()}{' '}
            </span>
            {left((soon.length === 1 ? first : soon.at(-1))?.window?.end)}
          </span>
          {may && soon.length === 1 && (
            <Button
              aria-label={ts('more.name', { what: ts('more.60'), reason: first.reason })}
              isDisabled={acts.busy !== null}
              onPress={() => {
                acts.extend(first, 60);
              }}
            >
              {ts('more.60')}
            </Button>
          )}
        </span>
      )}
    </div>
  );
}

export function SilenceMark(): JSX.Element {
  const { routeId } = useShellRoute();
  return (
    <>
      {!OWN.includes(routeId ?? '') && <Mark />}
      <SaidMessage />
    </>
  );
}
