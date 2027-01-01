/**
 * A filter of the Rules room (#529 §3.6, ALR-102): a combo box over the boards, teams or folders of
 * the rules the caller can read, in the server's pages (`GET /alerting/rule-filter-options`). It
 * follows `MetricPicker`: React Aria's `ComboBox` in the kit `Popover`, open on focus, the rest of
 * the page inert while the list is open. Typing searches the server 150 ms after it stops
 * (`['ruleFilterOption', field, q]`, every page of the search in one infinite query); nothing is
 * filtered here. Each option shows its label and its detail (a board's folder and uid), which
 * tells same-titled boards apart. While another page exists, a last row "Show more" loads it when
 * chosen or when it scrolls into view.
 *
 * Choosing an option hands its value to `onChange`; Escape on an empty input clears the filter
 * (`onChange('')`). A value from the URL is shown by its option, looked up by searching for the
 * value and paging until the option with that value is found; a value no page holds is shown as
 * it is (a team is its own label and is never looked up).
 */
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import {
  ComboBox,
  ComboBoxStateContext,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  Text,
  type Key,
} from 'react-aria-components';
import type { Api } from '../../api/Api';
import type { RuleFilterOption, RuleOptionField } from '../../api/types';
import { useApi } from '../../app/providers';
import { ta } from '../../alerts/t';
import { cx } from '../../kit/cx';
import { chip, chipLabel } from '../../kit/FieldChip';
import { Icon } from '../../kit/Icon';
import { inertOutside } from '../../kit/inertOutside';
import { Popover } from '../../kit/Popover';
import styles from './Alerts.module.css';

/** The search waits this long after the last key (§3.6). */
export const FILTER_DEBOUNCE_MS = 150;
/** The key of the "Show more" row; never a uid (uids are `[a-z0-9-]`, no underscore). */
const MORE = '__more';

/** What the input shows for an option: a board with its folder and uid, else its label. */
export function optionText(field: RuleOptionField, o: RuleFilterOption): string {
  return field === 'board' && o.detail !== undefined ? `${o.label} · ${o.detail}` : o.label;
}

/** An option's accessible name: its label and its detail. */
function optionName(o: RuleFilterOption): string {
  return o.detail === undefined ? o.label : `${o.label} · ${o.detail}`;
}

/**
 * The option of `value`, searched for by the value and paged until the option is found or the
 * pages end (null: no page holds it; review r1 #1). React Query aborts `signal` when the value
 * changes or the combo box unmounts, which stops the paging.
 */
async function resolveOption(
  api: Api,
  field: RuleOptionField,
  value: string,
  signal: AbortSignal,
): Promise<RuleFilterOption | null> {
  let cursor: string | null = null;
  for (;;) {
    signal.throwIfAborted();
    const page = await api.ruleFilterOptions(field, value, cursor, signal);
    const hit = page.items.find((o) => o.value === value);
    if (hit !== undefined) return hit;
    if (page.next === null) return null;
    cursor = page.next;
  }
}

/** Hands the combo box's state to `onState` (to reopen the list after "Show more"). */
function StateGrab({
  onState,
}: {
  readonly onState: (s: { open: () => void; close: () => void } | null) => void;
}): null {
  const state = useContext(ComboBoxStateContext);
  useEffect(() => {
    onState(state);
  }, [state, onState]);
  return null;
}

/** Loads the next page when the "Show more" row scrolls into view. */
function MoreRow({ onSeen }: { readonly onSeen: () => void }): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const seen = useRef(onSeen);
  useEffect(() => {
    seen.current = onSeen;
  });
  useEffect(() => {
    const el = ref.current;
    if (el === null || typeof IntersectionObserver === 'undefined') return undefined;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) seen.current();
    });
    io.observe(el);
    return () => {
      io.disconnect();
    };
  }, []);
  return <span ref={ref}>{ta('alerts.rules.moreOptions')}</span>;
}

export interface FilterComboProps {
  readonly field: RuleOptionField;
  readonly label: string;
  /** Shown while no value is set ("All boards"). */
  readonly placeholder: string;
  /** The URL's value; '' is none. */
  readonly value: string;
  /** A chosen value, or '' to clear. */
  readonly onChange: (value: string) => void;
}

type Row = RuleFilterOption | { readonly value: typeof MORE };

export function FilterCombo({
  field,
  label,
  placeholder,
  value,
  onChange,
}: FilterComboProps): JSX.Element {
  const api = useApi();
  const keep = `[data-filter-combo="${field}"], [data-filter-combo-popover="${field}"]`;
  /** The text typed while the input has focus; null when it does not. */
  const [text, setText] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [opened, setOpened] = useState(false);
  const [open, setOpen] = useState(false);
  /** The option last chosen here: shown at once, without a lookup. */
  const [chosen, setChosen] = useState<RuleFilterOption | null>(null);
  const state = useRef<{ open: () => void; close: () => void } | null>(null);
  const release = useRef<(() => void) | null>(null);
  const free = (): void => {
    release.current?.();
    release.current = null;
  };
  useLayoutEffect(() => {
    if (!open) return;
    release.current = inertOutside(keep);
    return () => {
      release.current?.();
      release.current = null;
    };
  }, [open, keep]);

  useEffect(() => {
    const next = (text ?? '').trim();
    if (next === q) return undefined;
    const id = window.setTimeout(() => {
      setQ(next);
    }, FILTER_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [text, q]);

  const pages = useInfiniteQuery({
    queryKey: ['ruleFilterOption', field, q],
    queryFn: ({ pageParam, signal }) => api.ruleFilterOptions(field, q, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
    enabled: opened,
    placeholderData: keepPreviousData,
  });
  const known = chosen !== null && chosen.value === value ? chosen : null;
  const resolved = useQuery({
    queryKey: ['ruleFilterOptionValue', field, value],
    queryFn: ({ signal }) => resolveOption(api, field, value, signal),
    enabled: value !== '' && field !== 'team' && known === null,
    staleTime: Infinity,
  });
  const current: RuleFilterOption | null =
    value === ''
      ? null
      : (known ?? (field === 'team' ? { value, label: value } : (resolved.data ?? null)));
  const shown = value === '' ? '' : current === null ? value : optionText(field, current);

  const options = pages.data?.pages.flatMap((p) => p.items) ?? [];
  const rows: Row[] = pages.hasNextPage ? [...options, { value: MORE }] : options;
  const more = (): void => {
    if (!pages.isFetchingNextPage) void pages.fetchNextPage();
  };
  /**
   * Set by choosing Show more: the list stays open (React Aria closes it when the chosen row goes)
   * until an option is chosen, Escape or Tab is pressed, or the input loses focus.
   */
  const keepOpen = useRef(false);
  const reopen = (): void => {
    window.setTimeout(() => {
      if (keepOpen.current) state.current?.open();
    }, 0);
  };
  const longer = options.length;
  useEffect(() => {
    if (keepOpen.current) state.current?.open();
  }, [longer]);

  const pick = (k: Key | null): void => {
    if (k === null) return;
    if (k === MORE) {
      keepOpen.current = true;
      more();
      reopen();
      return;
    }
    const o = options.find((x) => x.value === k);
    if (o === undefined) return;
    keepOpen.current = false;
    free();
    setChosen(o);
    // The value stays null (the URL holds the choice), so React Aria does not close the list on
    // a choice; it is closed here. The input empties, showing the choice as its placeholder.
    state.current?.close();
    setText((t) => (t === null ? null : ''));
    onChange(o.value);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Tab' || e.key === 'Escape') keepOpen.current = false;
    if (e.key === 'Tab') free();
    if (e.key === 'Escape' && (text ?? '') === '' && value !== '') {
      e.preventDefault();
      setChosen(null);
      onChange('');
    }
  };

  return (
    <ComboBox
      menuTrigger="focus"
      allowsEmptyCollection
      items={rows}
      inputValue={text ?? shown}
      onInputChange={(v) => {
        if (text !== null) setText(v);
      }}
      value={null}
      onChange={pick}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o && keepOpen.current) reopen();
        if (o) setOpened(true);
      }}
      data-filter-combo={field}
      className={cx(chip, styles['filterCombo'])}
    >
      <StateGrab
        onState={(s) => {
          state.current = s;
        }}
      />
      <Label className={chipLabel}>{label}</Label>
      <Input
        className={cx(styles['filterInput'])}
        placeholder={shown === '' ? placeholder : shown}
        onKeyDown={onKeyDown}
        onFocus={() => {
          // React Aria focuses the input again while it already has focus (after a choice in
          // the list): only a fresh focus starts a new search.
          setText((t) => t ?? '');
        }}
        onBlur={() => {
          keepOpen.current = false;
          setText(null);
        }}
      />
      <Icon name="chevron-down" />
      <Popover
        className={cx(styles['filterPopover'])}
        placement="bottom start"
        data-filter-combo-popover={field}
      >
        <ListBox<Row>
          renderEmptyState={() => (
            <p className={cx(styles['filterNote'])}>
              {pages.isPending && opened ? '…' : ta('alerts.rules.noOptions')}
            </p>
          )}
        >
          {(o: Row) =>
            !('label' in o) ? (
              <ListBoxItem
                id={MORE}
                textValue={ta('alerts.rules.moreOptions')}
                className={cx(styles['filterOption'], styles['filterOptionMore'])}
              >
                <MoreRow onSeen={more} />
              </ListBoxItem>
            ) : (
              <ListBoxItem
                id={o.value}
                textValue={optionName(o)}
                aria-label={optionName(o)}
                className={cx(styles['filterOption'])}
              >
                <span className={cx(styles['filterOptionLabel'])}>{o.label}</span>
                {o.detail !== undefined && (
                  <Text slot="description" className={cx(styles['filterOptionDetail'])}>
                    {o.detail}
                  </Text>
                )}
              </ListBoxItem>
            )
          }
        </ListBox>
      </Popover>
    </ComboBox>
  );
}
