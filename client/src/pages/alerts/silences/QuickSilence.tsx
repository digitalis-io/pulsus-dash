/**
 * Silencing an alert or a rule, in a dialog over where it was seen (ALR-077): how long, why, and what. All of the alert's labels
 * are ticked, which is this very alert; a line less mutes all that are like it, and the count beside it says how many.
 */
import { useId, useState, type JSX } from 'react';
import { ToggleButton } from 'react-aria-components';
import { HUES } from '../../../alerts/hues';
import { useActs } from '../../../alerts/silences/acts';
import { atOnceText, isLater, saveLabel } from '../../../alerts/silences/label';
import { useNow, useSilences } from '../../../alerts/silences/reads';
import { useSaving } from '../../../alerts/silences/saving';
import {
  linesOf,
  RULE_LINE,
  scopeOfTicks,
  SELF_LINE,
  type Target,
} from '../../../alerts/silences/scope';
import { ts } from '../../../alerts/silences/t';
import {
  lengthEnd,
  newWhen,
  toSchedule,
  withLength,
  type Length,
  type When,
} from '../../../alerts/silences/when';
import { momentText, zoneText } from '../../../alerts/silences/words';
import { partOf, wrongText } from '../../../alerts/silences/wrong';
import { browserTimeZone } from '../../../i18n/format';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import { IconButton } from '../../../kit/IconButton';
import { useTimeZone } from '../../../state/timeZone';
import styles from './Form.module.css';
import { Doubtful } from './Doubtful';
import { MutedNow } from './MutedNow';
import { Tray } from './parts';
import { TimeStrip } from './TimeStrip';
import { NextTimes, WhenFields } from './WhenFields';
import { SaveButton, WhyFields, WhyNeeded } from './WhyFields';

const OFFERED = ['30m', '1h', 'morning'] as const satisfies Length[];

export function QuickSilence(p: {
  readonly target: Target;
  readonly onClose: () => void;
}): JSX.Element {
  const { target, onClose } = p;
  const zone = useTimeZone();
  const now = useNow();
  const acts = useActs();
  const lines = linesOf(target);
  const [ticks, setTicks] = useState<ReadonlySet<string>>(() => new Set(lines));
  const [when, setWhen] = useState<When>(() => newWhen(zone));
  /** One of the offered lengths, or a time of one's own. */
  const [length, setLength] = useState<(typeof OFFERED)[number] | 'other'>('1h');
  const [reason, setReason] = useState('');
  const hint = useId();
  const saving = useSaving({
    body: { scope: scopeOfTicks(target, ticks), schedule: toSchedule(when), reason },
    of: null,
    onSaved: (s) => {
      acts.saved(s, true);
      onClose();
    },
  });
  const { counted } = saving;
  const present = useSilences('now');
  const part = partOf(counted.wrong) ?? partOf(saving.error);
  const wrong = part === null ? null : wrongText(counted.wrong ?? saving.error);
  const isRule = target.instance === undefined;

  const pick = (l: (typeof OFFERED)[number] | 'other'): void => {
    setLength(l);
    if (l !== 'other') setWhen(withLength(newWhen(zone), l, now));
  };
  const nameOf = (line: string): string =>
    line === RULE_LINE ? ts('line.rule') : line === SELF_LINE ? ts('line.self') : line;
  const valueOf = (line: string): string =>
    line === RULE_LINE
      ? target.rule.title
      : line === SELF_LINE
        ? ts('line.self.value')
        : (target.labels[line] ?? '');

  return (
    <ModalDialog
      title={ts('form.of', { what: target.rule.title })}
      isOpen
      size="fit"
      onCloseRequest={() => !saving.busy}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <IconButton
        slot="close"
        icon="x"
        aria-label={ts('form.close')}
        className={cx(styles['close'])}
      />
      <div className={cx(styles['quick'])} data-quick-silence="">
        <div className={cx(styles['quickLeft'])}>
          <div className={cx(styles['quickFields'])}>
            <Tray
              isFilled
              hue={HUES.time}
              title={ts('form.long')}
              name="long"
              level={3}
              right={
                // Not the browser's own: the times below are easily taken for those of the wall clock.
                zone !== browserTimeZone() && (
                  <span className={cx(styles['zone'])}>{zoneText(zone)}</span>
                )
              }
            >
              <div className={cx(styles['offered'])} role="group" aria-label={ts('form.long')}>
                {OFFERED.map((l) => (
                  <ToggleButton
                    key={l}
                    className={cx(styles['length'])}
                    isSelected={length === l}
                    onChange={() => {
                      pick(l);
                    }}
                  >
                    <b>{ts(`length.${l}`)}</b>
                    <small>{momentText(lengthEnd(l, now, zone), now, zone)}</small>
                  </ToggleButton>
                ))}
                <ToggleButton
                  className={cx(styles['length'])}
                  isSelected={length === 'other'}
                  aria-expanded={length === 'other'}
                  onChange={() => {
                    pick('other');
                  }}
                >
                  <b>{ts('length.other')}</b>
                  <small>{ts(length === 'other' ? 'length.other.on' : 'length.other.note')}</small>
                </ToggleButton>
              </div>
              {length === 'other' && (
                <div className={cx(styles['otherTime'])}>
                  <WhenFields
                    when={when}
                    now={now}
                    begun={false}
                    lengths={false}
                    onChange={setWhen}
                  />
                  <TimeStrip when={when} now={now} onChange={setWhen} />
                  {when.repeat !== null && counted.shown !== null && part !== 'when' && (
                    <NextTimes windows={counted.shown.windows.slice(0, 3)} now={now} zone={zone} />
                  )}
                </div>
              )}
              {part === 'when' && (
                <p className={cx(styles['partWrong'])} role="alert">
                  {wrong}
                </p>
              )}
            </Tray>
            <Tray
              isFilled
              hue={HUES.reason}
              title={ts('form.why')}
              name="why"
              level={3}
              right={<WhyNeeded saving={saving} />}
            >
              <WhyFields value={reason} saving={saving} onChange={setReason} />
            </Tray>
          </div>
          <SaveButton
            saving={saving}
            label={saveLabel(when, now)}
            icon="bell-off"
            atOnce={atOnceText(when, now, true)}
          />
        </div>
        <Tray isFilled hue={HUES.labels} title={ts('form.what')} name="what" level={3}>
          <div
            className={cx(styles['lines'])}
            role="group"
            aria-label={ts('form.what')}
            aria-describedby={hint}
          >
            {lines.map((line) =>
              isRule ? (
                // The rule is all that there is to say.
                <p key={line} className={cx(styles['line'])}>
                  <span className={cx(styles['lineName'])}>{nameOf(line)}</span>
                  <b>{valueOf(line)}</b>
                </p>
              ) : (
                <div
                  key={line}
                  className={cx(styles['line'])}
                  data-on={ticks.has(line) ? '' : undefined}
                >
                  <Checkbox
                    isSelected={ticks.has(line)}
                    onChange={(on) => {
                      const next = new Set(ticks);
                      if (on) next.add(line);
                      else next.delete(line);
                      setTicks(next);
                    }}
                  >
                    <span className={cx(styles['lineName'])}>{nameOf(line)}</span>
                    <b title={valueOf(line)}>{valueOf(line)}</b>
                  </Checkbox>
                </div>
              ),
            )}
          </div>
          <p id={hint} className={cx(styles['hint'])} hidden={isRule}>
            {ticks.size === lines.length
              ? ts('line.untick')
              : ticks.size === 0
                ? ts('line.all')
                : // Keeps its line, so that nothing moves.
                  '\u00a0'}
          </p>
          {part === 'what' && (
            <p className={cx(styles['partWrong'])} role="alert">
              {wrong}
            </p>
          )}
          <Doubtful read={present} now={now} zone={zone} />
          <MutedNow counted={counted} now={now} later={isLater(when, now)} page={false} />
        </Tray>
      </div>
    </ModalDialog>
  );
}
