/**
 * The alert history's filters (#792 §4.1), all in the address: the state, the severity, a rule, labels
 * and a text; the rule and the labels as chips. Under 720 px they are in one popover, beside the
 * search (the style sheet shows the one or the other).
 */
import { useQueries, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from 'react';
import { DialogTrigger } from 'react-aria-components';
import type { AlertEvent } from '../../../api/types';
import { th } from '../../../alerts/history/t';
import { useApi } from '../../../app/providers';
import { Bar, ChipRow } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { SetChip } from '../../../kit/FieldChip';
import { Icon } from '../../../kit/Icon';
import { inTextField } from '../../../kit/inTextField';
import { Popover } from '../../../kit/Popover';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import { Select } from '../../../kit/Select';
import { SuggestField } from '../../../kit/SuggestField';
import { FilterField } from '../../../shell/tree/FilterField';
import { stillOn, useRouterInstance } from '../../../state/useLeaving';
import {
  EVENT_SEVERITIES,
  EVENT_STATES,
  isLabelFilter,
  NO_HISTORY_FILTER,
  type HistoryParams,
  type useHistoryParams,
} from '../../../state/useHistoryParams';
import { severityHealth } from '../../../alerts/stateMarks';
import { StateEncoding } from '../../../theme/stateEncoding';
import styles from './History.module.css';

const NOTHING = (): void => undefined;

type Params = ReturnType<typeof useHistoryParams>;

/** The rule by its title, among the rules the server finds. */
function RuleField({ onPick }: { readonly onPick: (uid: string) => void }): JSX.Element {
  const api = useApi();
  const [q, setQ] = useState('');
  const rules = useQuery({
    queryKey: ['historyRules', q],
    queryFn: ({ signal }) => api.listAlertRules(q === '' ? {} : { q }, signal),
    placeholderData: (old) => old,
  });
  return (
    <SuggestField
      label={th('history.rule')}
      value={q}
      items={(rules.data?.items ?? []).map((r) => ({ id: r.uid, text: r.title }))}
      onChange={setQ}
      onPick={onPick}
    />
  );
}

function LabelForm({
  events,
  onAdd,
}: {
  readonly events: readonly AlertEvent[];
  readonly onAdd: (label: string) => void;
}): JSX.Element {
  const [name, setName] = useState('');
  const [op, setOp] = useState<'=' | '!='>('=');
  const [value, setValue] = useState('');
  const known = (xs: readonly string[]) =>
    [...new Set(xs)].sort().map((text) => ({ id: text, text }));
  const ready = /^[^=!\s]+$/.test(name.trim()) && isLabelFilter(name.trim() + op + value);
  return (
    <form
      className={cx(styles['form'])}
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        onAdd(name.trim() + op + value);
        setName('');
        setValue('');
      }}
    >
      <SuggestField
        label={th('history.label.name')}
        value={name}
        items={known(events.flatMap((e) => Object.keys(e.labels)))}
        onChange={setName}
        mono
      />
      <Select
        label={th('history.label.op')}
        value={op}
        options={[
          { id: '=', label: th('history.label.is') },
          { id: '!=', label: th('history.label.isNot') },
        ]}
        onChange={setOp}
      />
      <SuggestField
        label={th('history.label.value')}
        value={value}
        items={known(events.flatMap((e) => e.labels[name.trim()] ?? []))}
        onChange={setValue}
        mono
      />
      <Button type="submit" variant="primary" isDisabled={!ready}>
        {th('history.label.add')}
      </Button>
    </form>
  );
}

function Search({
  q,
  set,
}: {
  readonly q: string;
  readonly set: (q: string) => void;
}): JSX.Element {
  const [text, setText] = useState(q);
  const box = useRef<HTMLInputElement>(null);
  const router = useRouterInstance();
  // The address follows the box a moment after typing stops; Back and Forward move the box.
  const written = useRef(q);
  useEffect(() => {
    if (q === written.current) return;
    written.current = q;
    setText(q);
  }, [q]);
  useEffect(() => {
    const next = Array.from(text.trim()).slice(0, 100).join('');
    if (next === written.current) return undefined;
    const entry = router?.state.location.key ?? null;
    const id = window.setTimeout(() => {
      // A click may have left the list, or be on its way to.
      if (!stillOn(router, entry)) return;
      written.current = next;
      set(next);
    }, 250);
    return () => {
      window.clearTimeout(id);
    };
  }, [text, set, router]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || inTextField(e.target)) return;
      e.preventDefault();
      box.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  return (
    <div className={cx(styles['find'])}>
      <FilterField
        ref={box}
        label={th('history.search')}
        hint={th('history.search.hint')}
        text={text}
        count={null}
        onText={setText}
        onClear={() => {
          setText('');
        }}
        onDown={NOTHING}
        onEnter={NOTHING}
      />
    </div>
  );
}

export function Filters({
  params: p,
  set,
  events,
  children,
}: Params & {
  readonly events: readonly AlertEvent[];
  /** What can be done with the list. */
  readonly children: ReactNode;
}): JSX.Element {
  const api = useApi();
  const hint = useId();
  const go = (next: Partial<HistoryParams>): void => {
    set(next, { replace: false });
  };
  // The titles of the rules: what an event says, else the rule itself; a deleted one has its uid only.
  const seen = new Map(events.map((e) => [e.rule.uid, e.rule.title]));
  const titles = useQueries({
    queries: p.rules.map((uid) => ({
      queryKey: ['historyRule', uid],
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        (await api.getAlertRule(uid, signal)).spec.title,
      enabled: !seen.has(uid),
      retry: false,
    })),
  });

  const severity = (isChip: boolean): JSX.Element => (
    <Select<HistoryParams['severity']>
      isChip={isChip}
      label={th('history.severity')}
      value={p.severity}
      options={[
        { id: 'all', label: th('history.severity.all') },
        ...EVENT_SEVERITIES.map((s) => ({
          id: s,
          label: `${StateEncoding[severityHealth(s)].glyph} ${s}`,
        })),
      ]}
      onChange={(v) => {
        go({ severity: v });
      }}
    />
  );
  const pickRule = (uid: string): void => {
    go({ rules: [...new Set([...p.rules, uid])] });
  };
  const addLabel = (l: string): void => {
    go({ labels: [...new Set([...p.labels, l])] });
  };
  const chips = [
    ...p.rules.map((uid, i) => ({
      id: `rule ${uid}`,
      name: th('history.rule'),
      value: seen.get(uid) ?? titles[i]?.data ?? uid,
      text: th('history.rule.chip', { title: seen.get(uid) ?? titles[i]?.data ?? uid }),
      next: { rules: p.rules.filter((x) => x !== uid) },
    })),
    ...p.labels.map((l) => {
      const at = l.search(/!?=/);
      return {
        id: l,
        name: l.slice(0, at),
        value: l.slice(at).replace(/^!?=/, '$& '),
        text: l,
        next: { labels: p.labels.filter((x) => x !== l) },
      };
    }),
  ];
  const n = chips.length + Number(p.state !== 'all') + Number(p.severity !== 'all');

  return (
    <Bar
      label={th('history.actions')}
      actions={children}
      chosen={
        <div role="group" aria-label={th('history.filters')}>
          <ChipRow>
            <Search
              q={p.q}
              set={(q) => {
                set({ q }, { replace: true });
              }}
            />
            <div className={cx(styles['wide'])}>
              <SegmentedControl
                label={th('history.show')}
                value={p.state}
                options={(['all', ...EVENT_STATES] as const).map((s) => ({
                  id: s,
                  label: th(`history.state.${s}`),
                  ...(s === 'interrupted' ? { describedBy: hint } : {}),
                }))}
                onChange={(v) => {
                  go({ state: v });
                }}
              />
              <span
                id={hint}
                className={cx(p.state === 'interrupted' ? styles['hint'] : styles['srOnly'])}
              >
                {th('history.interrupted.hint')}
              </span>
              {severity(true)}
              <DialogTrigger>
                <Button variant="ghost">
                  <Icon name="plus" />
                  {th('history.rule')}
                </Button>
                <Popover wash placement="bottom start">
                  <Dialog aria-label={th('history.rule')}>
                    {({ close }) => (
                      <div className={cx(styles['form'])}>
                        <RuleField
                          onPick={(uid) => {
                            close();
                            pickRule(uid);
                          }}
                        />
                      </div>
                    )}
                  </Dialog>
                </Popover>
              </DialogTrigger>
              <DialogTrigger>
                <Button variant="ghost">
                  <Icon name="plus" />
                  {th('history.label')}
                </Button>
                <Popover wash placement="bottom start">
                  <Dialog aria-label={th('history.label')}>
                    {({ close }) => (
                      <LabelForm
                        events={events}
                        onAdd={(l) => {
                          close();
                          addLabel(l);
                        }}
                      />
                    )}
                  </Dialog>
                </Popover>
              </DialogTrigger>
            </div>
            <div className={cx(styles['narrow'])}>
              <DialogTrigger>
                <Button>
                  <Icon name="filter" />
                  {n === 0 ? th('history.filters') : th('history.filters.n', { n })}
                </Button>
                <Popover wash placement="bottom start">
                  <Dialog aria-label={th('history.filters')}>
                    <div className={cx(styles['form'])}>
                      <Select<HistoryParams['state']>
                        label={th('history.show')}
                        value={p.state}
                        options={(['all', ...EVENT_STATES] as const).map((s) => ({
                          id: s,
                          label: th(`history.state.${s}`),
                        }))}
                        onChange={(v) => {
                          go({ state: v });
                        }}
                      />
                      <p className={cx(styles['hint'])}>
                        {th('history.state.interrupted')}: {th('history.interrupted.hint')}
                      </p>
                      {severity(false)}
                      <RuleField onPick={pickRule} />
                    </div>
                    <LabelForm events={events} onAdd={addLabel} />
                  </Dialog>
                </Popover>
              </DialogTrigger>
            </div>
            {chips.map((c) => (
              <SetChip
                key={c.id}
                name={c.name}
                value={c.value}
                isWhole
                hint={c.text}
                press={null}
                remove={{
                  label: th('history.remove', { text: c.text }),
                  run: () => {
                    go(c.next);
                  },
                }}
              />
            ))}
            {(n > 0 || p.q !== '') && (
              <Button
                variant="ghost"
                onPress={() => {
                  go(NO_HISTORY_FILTER);
                }}
              >
                <Icon name="x" />
                {th('history.clear')}
              </Button>
            )}
          </ChipRow>
        </div>
      }
    />
  );
}
