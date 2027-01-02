/** Whether the audit log is as it was written (ENT-017, #992): part after part from the oldest entry to the newest, up to the first fault. */
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import type { AuditCheck } from '../../../api/audit';
import { isUnanswered } from '../../../api/boardHistory';
import { isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import { formatDate } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Section } from '../../../kit/Section';
import { TextField } from '../../../kit/TextField';
import { focusLost } from '../../../shell/tree/focusLost';
import { StateEncoding } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import styles from './Audit.module.css';
import { reasonOf } from './auditText';
import { count, entries, foundOf, joined, moment, namesOf, type Line } from './checkText';
import { tau, type AuditTextId } from './words';

/** Between two parts of this one somebody else's may have its turn. */
const BUSY_MS = 3_000;
const BUSY_MOST = 10;
/** So long after the end it can't be closed: a press that was meant for Stop isn't for Close. */
const CLOSE_MS = 400;

interface State {
  readonly is: 'running' | 'stopped' | 'done' | 'failed';
  /** What is checked so far; null: nothing, or that doesn't hold any more. */
  readonly all: AuditCheck | null;
  /** The hash that it is compared with. */
  readonly expect?: string | undefined;
  /** Why it failed. */
  readonly why?: AuditTextId;
}

const whyOf = (e: unknown): AuditTextId =>
  reasonOf(e) === 'audit.check.busy'
    ? 'check.busy'
    : isApiError(e, 'invalid')
      ? 'check.again'
      : isUnanswered(e)
        ? 'check.lost'
        : 'check.failed';

function linesOf({ is, all, expect, why }: State, timeZone: string): readonly Line[] {
  if (is === 'running') return [];
  const found =
    all === null && is === 'failed'
      ? []
      : foundOf(all ?? { checked: 0 }, timeZone, {
          isWhole: is === 'done',
          expect: expect !== undefined && all !== null,
        });
  if (is === 'done') return found;
  return [{ text: tau(is === 'stopped' ? 'check.stopped' : (why ?? 'check.failed')) }, ...found];
}

/** The entries of one kind to look at, each a button that shows it. */
function Looks({
  text,
  some,
  names,
  show,
}: {
  readonly text: string;
  readonly some: NonNullable<AuditCheck['unclear']>;
  /** The time of each. */
  readonly names: ReadonlyMap<string, string>;
  readonly show: (id: string) => void;
}): JSX.Element {
  const more = some.count - some.ids.length;
  return (
    <div role="group" aria-label={text} className={cx(styles['check'])}>
      <p>{text}</p>
      <div className={cx(styles['looks'])}>
        {some.ids.map((id) => (
          <Button
            key={id}
            onPress={() => {
              show(id);
            }}
          >
            {names.get(id)}
          </Button>
        ))}
        {more > 0 && <span>{tau('check.more', { n: count(more) })}</span>}
      </div>
    </div>
  );
}

function Compare({
  isRunning,
  onCompare,
}: {
  readonly isRunning: boolean;
  readonly onCompare: (hash: string) => void;
}): JSX.Element {
  const [hash, setHash] = useState('');
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <form
      className={cx(styles['compare'])}
      onSubmit={(e) => {
        e.preventDefault();
        const given = hash.trim().toLowerCase();
        const isHash = /^[0-9a-f]{64}$/.test(given);
        setError(isHash ? null : tau('check.expect.wrong'));
        if (!isHash) input.current?.focus();
        else if (!isRunning) onCompare(given);
      }}
    >
      <TextField
        label={tau('check.expect')}
        mono
        value={hash}
        onChange={setHash}
        error={error}
        inputRef={input}
        autoComplete="off"
        spellCheck="false"
      />
      <Button type="submit" isPending={isRunning}>
        {tau('check.compare.do')}
      </Button>
    </form>
  );
}

export function useAuditCheck(
  timeZone: string,
  show: (id: string) => void,
): { readonly button: JSX.Element; readonly result: JSX.Element | null } {
  const api = useApi();
  const [state, setState] = useState<State | null>(null);
  const [isComparing, setComparing] = useState(false);
  const running = useRef<AbortController | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(
    () => () => {
      running.current?.abort();
    },
    [],
  );
  const run = async (from: AuditCheck | null, expect?: string): Promise<void> => {
    const own = new AbortController();
    running.current?.abort();
    running.current = own;
    let all = from;
    let waits = 0;
    setState({ is: 'running', all, expect });
    try {
      const log = await api.audit();
      for (let isOn = true; isOn;) {
        try {
          all = joined(all, await log.check({ after: all?.next, expect }, own.signal));
          waits = 0;
          isOn = all.next !== undefined;
        } catch (e) {
          if (all === null || whyOf(e) !== 'check.busy' || ++waits > BUSY_MOST) throw e;
          await new Promise((r) => setTimeout(r, BUSY_MS));
        }
        if (own.signal.aborted) return;
        setState({ is: isOn ? 'running' : 'done', all, expect });
      }
    } catch (e) {
      if (own.signal.aborted) return;
      const why = whyOf(e);
      setState({ is: 'failed', why, expect, all: why === 'check.again' ? null : all });
    }
  };
  /** The button that was pressed goes. */
  const toButton = (): void => button.current?.focus();
  const isRunning = state?.is === 'running';
  const all = state?.all ?? null;
  const broken = all?.broken;
  const names = namesOf([...(all?.unclear?.ids ?? []), ...(all?.late?.ids ?? [])], timeZone);
  const outcome = useRef<HTMLDivElement>(null);
  const stopHas = useRef(false);
  const [mayClose, setMayClose] = useState(false);
  // Stop goes, and the outcome takes the focus: a second Enter does nothing there.
  useLayoutEffect(() => {
    if (!isRunning && stopHas.current && focusLost()) outcome.current?.focus();
    if (!isRunning) stopHas.current = false;
  }, [isRunning]);
  useEffect(() => {
    if (isRunning) return undefined;
    const id = window.setTimeout(() => {
      setMayClose(true);
    }, CLOSE_MS);
    return () => {
      window.clearTimeout(id);
      setMayClose(false);
    };
  }, [isRunning]);
  const look = (id: string | undefined, says: AuditTextId): JSX.Element | null =>
    id === undefined ? null : (
      <Button
        onPress={() => {
          show(id);
        }}
      >
        {tau(says)}
      </Button>
    );
  return {
    button: (
      <Button
        ref={button}
        variant="ghost"
        isPending={isRunning}
        onPress={() => {
          setComparing(false);
          void run(null);
        }}
      >
        <Icon name="check" className={cx(styles['sign'])} />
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
            isRunning ? (
              <Button
                key="stop"
                onFocusChange={(has) => {
                  stopHas.current = has;
                }}
                onPress={() => {
                  running.current?.abort();
                  setState({ ...state, is: 'stopped' });
                }}
              >
                {tau('check.stop')}
              </Button>
            ) : (
              <Button
                // Another element once it may be pressed: no press that began before goes on there.
                key={`close ${String(mayClose)}`}
                isDisabled={!mayClose}
                onPress={() => {
                  toButton();
                  setComparing(false);
                  setState(null);
                }}
              >
                {tau('check.close')}
              </Button>
            )
          }
        >
          <div className={cx(styles['check'])}>
            {isRunning && (
              <p>
                {all?.to === undefined
                  ? tau('check.begins')
                  : tau('check.at', {
                      n: entries(all.checked),
                      to: formatDate(Date.parse(all.to), timeZone),
                    })}
              </p>
            )}
            {/* Always there, so that its first words are read too; how far it is isn't read aloud. */}
            <div
              ref={outcome}
              role="status"
              tabIndex={-1}
              className={cx(styles['check'], styles['outcome'])}
            >
              {linesOf(state, timeZone).map(({ text, tone }) =>
                tone === undefined ? (
                  <p key={text}>{text}</p>
                ) : (
                  <p key={text} className={cx(styles['verdict'], StateEncoding[tone].className)}>
                    <span aria-hidden="true">{StateEncoding[tone].glyph}</span>
                    <span>{text}</span>
                  </p>
                ),
              )}
            </div>
            {broken !== undefined && (
              <div className={cx(styles['looks'])}>
                {look(broken.id, 'check.show')}
                {broken.why === 'gap' && look(broken.after, 'check.show.before')}
              </div>
            )}
            {!isRunning &&
              (['unclear', 'late'] as const).map((k) => {
                const some = all?.[k];
                if (some === undefined) return null;
                const text =
                  some.count === 1
                    ? tau(`check.${k}.one`)
                    : tau(`check.${k}`, { n: entries(some.count) });
                return <Looks key={k} text={text} some={some} names={names} show={show} />;
              })}
            {/* After a fault it isn't the log's. */}
            {state.is === 'done' && broken === undefined && all?.hash !== undefined && (
              <p className={cx(pages['muted'])}>
                {all.to === undefined
                  ? tau('check.hash.only', { hash: all.hash })
                  : tau('check.hash', { hash: all.hash, at: moment(all.to, timeZone) })}
              </p>
            )}
            {!isRunning && state.is !== 'done' && all?.next !== undefined && (
              <div>
                <Button
                  onPress={() => {
                    toButton();
                    void run(all, state.expect);
                  }}
                >
                  {tau('check.goOn')}
                </Button>
              </div>
            )}
            {isComparing ? (
              <Compare isRunning={isRunning} onCompare={(hash) => void run(null, hash)} />
            ) : (
              !isRunning && (
                <div>
                  <Button
                    onPress={() => {
                      setComparing(true);
                    }}
                  >
                    {tau('check.compare')}
                  </Button>
                </div>
              )
            )}
          </div>
        </Section>
      ),
  };
}
