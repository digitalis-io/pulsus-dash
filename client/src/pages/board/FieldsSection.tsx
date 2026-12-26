/**
 * The panel editor's Overrides section (#565 part A; T28 §4.2, VIZ-140, VIZ-144) on a line or stat
 * panel: the defaults of every field, then one card per override of chosen fields, in the order
 * they apply. A card selects its fields (a name, a pattern, a type or a query), says how many of
 * the preview's fields it matches, in their colours, and sets the properties added to it.
 *
 * What is stored is `vis.fields` alone. A card without a property is a draft: it says so, is never
 * stored and never lost in silence (the panel editor asks before it closes on one, `asked`). A
 * property added stores nothing until it has a value. Every edit is checked by the board validator
 * first: an invalid one shows its message under the control and the panel keeps its last valid
 * value. Move, Duplicate, Remove and Add each leave the focus where the next step is; Remove leaves
 * an Undo in the card's place.
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { DataPanelSpec, FieldMatcher, FieldProps } from '../../api/types';
import { MAX_FIELD_OVERRIDES } from '../../boards/fields';
import {
  fitCard,
  isDraft,
  matchedFields,
  matchError,
  matcherOf,
  matchText,
  moveCard,
  newCard,
  overridesOf,
  propError,
  propsOf,
  sameOverrides,
  withFieldConfig,
  withoutProp,
  type FieldCard,
  type FieldPropId,
} from '../../boards/fieldsEditor';
import { seriesColourIndex } from '../../engine/canvas2d/seriesColour';
import { t } from '../../i18n/t';
import { usePoliteAnnouncer } from '../../kit/announce';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem, MenuSection } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { Stepper } from '../../kit/Stepper';
import { SuggestField } from '../../kit/SuggestField';
import type { FieldInfo } from '../../vis/fields';
import type { UnitId } from '../../vis/units';
import styles from './FieldsSection.module.css';
import { ControlError, parseNumberText, Segmented, TextControl, type Parsed } from './StyleFields';
import section from './StyleSection.module.css';
import { unitChoices } from './UnitField';

type Vis = DataPanelSpec['vis'];
type By = FieldMatcher['by'];

export interface FieldsSectionProps {
  /** A `line` or `stat` panel's vis. */
  readonly vis: Vis;
  /** The cards (`useFieldCards`): the stored overrides and the drafts between them. */
  readonly cards: readonly FieldCard[];
  readonly onCards: (next: readonly FieldCard[]) => void;
  /** The preview's fields, as the matchers read them (`fieldInfosOf`); null before a result. */
  readonly fields: readonly FieldInfo[] | null;
  /** The refs in use. */
  readonly refs: readonly string[];
  /** Save errors under the panel's `/vis/fields`, mapped. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  /** The user asked to close the editor while a card is a draft. */
  readonly asked: boolean;
  /** A valid edit; `typing` when it came from a keystroke in a text field. */
  readonly onVis: (next: Vis, o?: { typing: true }) => void;
}

const BY: readonly By[] = ['name', 'regex', 'type', 'query'];
const TYPES = ['number', 'string', 'time', 'boolean'] as const;
const SIDES = ['left', 'right', 'hidden'] as const;
/** The most colours a card shows of its fields. */
const MAX_HUES = 4;

const propName = (id: FieldPropId): string => t(`editor.fields.${id}`);

/** The colours of `fields` in the chart (1 to 8), each once, in order. */
function huesOf(fields: readonly FieldInfo[]): readonly number[] {
  return [...new Set(fields.map((f) => seriesColourIndex(f) + 1))].slice(0, MAX_HUES);
}

/** An override's unit: one of the catalogue, or a custom one, which waits for its suffix. */
function UnitControl(p: {
  readonly value: FieldProps['unit'];
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onCommit: (v: FieldProps['unit'] | 'invalid', typing: boolean) => void;
}): JSX.Element {
  const choices = useMemo(() => unitChoices(), []);
  const [custom, setCustom] = useState(p.value?.id === 'custom');
  const [seen, setSeen] = useState(p.value);
  if (seen !== p.value) {
    setSeen(p.value);
    setCustom(p.value?.id === 'custom');
  }
  return (
    <>
      <Select<UnitId>
        label={propName('unit')}
        value={custom ? 'custom' : ((p.value?.id ?? null) as UnitId | null)}
        placeholder={t('editor.fields.choose')}
        options={choices}
        isDisabled={p.readOnly}
        error={custom ? null : p.error}
        onChange={(id) => {
          setCustom(id === 'custom');
          if (id !== 'custom') p.onCommit({ id }, false);
        }}
      />
      {custom && (
        <TextControl<string>
          label={t('editor.unit.suffix')}
          value={p.value?.suffix ?? null}
          format={(v) => v}
          parse={(s) => (s === '' ? null : s)}
          error={p.error}
          readOnly={p.readOnly}
          onCommit={(v) => {
            p.onCommit(v === null ? 'invalid' : { id: 'custom', suffix: v }, true);
          }}
        />
      )}
    </>
  );
}

/** One property's control: a valid value goes to `onSet`, an invalid one shows its message. */
function PropControl(p: {
  readonly id: FieldPropId;
  readonly set: FieldProps;
  /** The message of the properties with this edit, or null when they are valid. */
  readonly check: (next: FieldProps) => string | null;
  readonly saveError: string | null;
  readonly readOnly: boolean;
  readonly onSet: (next: FieldProps, typing: boolean) => void;
}): JSX.Element {
  const { id, set, readOnly } = p;
  const [error, setError] = useState<string | null>(null);
  const commit = (v: unknown, typing: boolean): void => {
    if (v === 'invalid') {
      setError(t(id === 'unit' ? 'field.board.unit.suffix.invalid' : 'editor.options.number'));
      return;
    }
    const next: FieldProps = v === null ? withoutProp(set, id) : { ...set, [id]: v };
    const message = v === null ? null : p.check(next);
    setError(message);
    if (message === null) p.onSet(next, typing);
  };
  const shown = error ?? p.saveError;
  const label = propName(id);
  const text = { label, error: shown, readOnly } as const;
  switch (id) {
    case 'unit':
      return <UnitControl value={set.unit} error={shown} readOnly={readOnly} onCommit={commit} />;
    case 'decimals':
      return (
        <Stepper
          label={label}
          value={set.decimals ?? null}
          placeholder={0}
          placeholderText={t('editor.style.auto')}
          step={1}
          min={0}
          max={10}
          error={shown}
          isDisabled={readOnly}
          onCommit={(v, x) => {
            commit(v, x.typing);
          }}
        />
      );
    case 'min':
    case 'max':
      return (
        <TextControl<number>
          {...text}
          value={set[id] ?? null}
          format={String}
          parse={parseNumberText}
          placeholder={t('editor.style.auto')}
          onCommit={(v: Parsed<number>) => {
            commit(v, true);
          }}
        />
      );
    case 'noValue':
    case 'displayName':
      return (
        <TextControl<string>
          {...text}
          value={set[id] ?? null}
          format={(v) => v}
          parse={(s) => (s === '' ? null : s)}
          placeholder={id === 'noValue' ? '—' : t('editor.fields.namePattern')}
          onCommit={(v) => {
            commit(v, true);
          }}
        />
      );
    case 'axisPlacement':
      return (
        <>
          <Segmented label={label}>
            <SegmentedControl
              label={label}
              options={SIDES.map((side) => ({
                id: side,
                label: t(
                  side === 'hidden' ? 'editor.fields.axis.hidden' : `editor.style.axis.${side}`,
                ),
              }))}
              value={set.axisPlacement ?? null}
              isDisabled={readOnly}
              onChange={(v) => {
                commit(v, false);
              }}
            />
          </Segmented>
          <ControlError error={shown} />
        </>
      );
  }
}

/** The matcher's value: a name of the preview or any other, a pattern, a type or a ref. */
function MatchValue(p: {
  readonly card: FieldCard;
  readonly names: readonly string[];
  readonly refs: readonly string[];
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onMatch: (next: FieldMatcher, typing: boolean) => void;
}): JSX.Element {
  const { match, id } = p.card;
  const label = t(`editor.fields.by.${match.by}`);
  const items = useMemo(() => p.names.map((text) => ({ id: text, text })), [p.names]);
  switch (match.by) {
    case 'name':
      return (
        <SuggestField
          key={id}
          label={label}
          value={match.name ?? ''}
          items={items}
          placeholder={t('editor.fields.namePlaceholder')}
          error={p.error}
          isDisabled={p.readOnly}
          onChange={(name) => {
            p.onMatch({ by: 'name', name }, true);
          }}
        />
      );
    case 'regex':
      return (
        <TextControl<string>
          label={label}
          value={match.pattern ?? null}
          format={(v) => v}
          parse={(s) => s}
          placeholder="^rx.*"
          mono
          error={p.error}
          readOnly={p.readOnly}
          onCommit={(pattern) => {
            p.onMatch({ by: 'regex', pattern: pattern ?? '' }, true);
          }}
        />
      );
    case 'type':
      return (
        <Select
          label={label}
          value={match.type ?? null}
          placeholder={t('editor.fields.choose')}
          // No query answers true or false yet: Boolean shows only where it is stored.
          options={TYPES.filter((x) => x !== 'boolean' || match.type === x).map((x) => ({
            id: x,
            label: t(`editor.fields.type.${x}`),
          }))}
          error={p.error}
          isDisabled={p.readOnly}
          onChange={(type) => {
            p.onMatch({ by: 'type', type }, false);
          }}
        />
      );
    case 'query': {
      const refs = match.ref === undefined ? p.refs : [...new Set([...p.refs, match.ref])].sort();
      return (
        <Select
          label={label}
          value={match.ref ?? null}
          placeholder={t('editor.fields.choose')}
          options={refs.map((x) => ({ id: x, label: x }))}
          error={p.error}
          isDisabled={p.readOnly}
          onChange={(ref) => {
            p.onMatch({ by: 'query', ref } as FieldMatcher, false);
          }}
        />
      );
    }
  }
}

/** What an action does to the card list, and where the focus goes. */
type CardAction = 'up' | 'down' | 'duplicate' | 'remove';

function Card(p: {
  readonly card: FieldCard;
  readonly index: number;
  readonly count: number;
  readonly vis: Vis;
  /** The preview's fields this card selects; null before a result. */
  readonly matched: readonly FieldInfo[] | null;
  /** The chart colours its fields by series. */
  readonly bySeries: boolean;
  readonly names: readonly string[];
  readonly refs: readonly string[];
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  readonly asked: boolean;
  readonly onCard: (next: FieldCard, typing: boolean) => void;
  readonly onAction: (id: number, action: CardAction) => void;
  /** Focus goes to `part` of the card once this render is on screen. */
  readonly onFocus: (id: number, part: string, menu?: boolean) => void;
}): JSX.Element {
  const { card, vis, readOnly, matched } = p;
  const n = p.index + 1;
  const noteId = useId();
  const draft = isDraft(card);
  const name = matchText(card.match);
  const kept = card.valid === null ? '' : matchText(card.valid);
  const invalid = card.valid !== card.match;
  const offered = propsOf(vis.kind, 'override');
  const shown = offered.filter((id) => card.set[id] !== undefined || card.rows.includes(id));
  const addable = offered.filter((id) => !shown.includes(id));
  const hues = matched === null || !p.bySeries ? [] : huesOf(matched);
  const onMatch = (match: FieldMatcher, typing: boolean): void => {
    const ok = matchError(vis, match) === null;
    p.onCard({ ...card, match, valid: ok ? match : draft ? null : card.valid }, typing);
  };
  const matchMessage = !invalid || name === '' ? null : matchError(vis, card.match);
  const saveError = p.errorAt('/match') ?? p.errorAt(`/match/${matchMember(card.match.by)}`);
  const note =
    p.asked && draft ? (
      <p id={noteId} role="alert" className={cx(styles['closing'])}>
        {t('editor.fields.closing')}
      </p>
    ) : draft ? (
      <p id={noteId} className={cx(styles['note'])}>
        {t(card.valid === null ? 'editor.fields.draftMatch' : 'editor.fields.draft')}
      </p>
    ) : null;
  const add = (id: FieldPropId): void => {
    p.onCard({ ...card, rows: [...card.rows, id] }, false);
    p.onFocus(card.id, id, true);
  };
  const item = (id: FieldPropId): JSX.Element => (
    <MenuItem
      key={id}
      id={id}
      onAction={() => {
        add(id);
      }}
    >
      {propName(id)}
    </MenuItem>
  );
  const standard = addable.filter((id) => id !== 'axisPlacement');
  return (
    <div
      role="group"
      aria-label={
        name === '' ? t('editor.fields.card', { n }) : t('editor.fields.cardOf', { n, name })
      }
      className={cx(styles['card'])}
      data-card={card.id}
      data-draft={draft ? '' : undefined}
    >
      <span className={cx(styles['rail'])} aria-hidden="true">
        {hues.map((h) => (
          <i key={h} data-hue={h} />
        ))}
      </span>
      <div className={cx(styles['head'])}>
        <Select<By>
          label={t('editor.fields.with')}
          value={card.match.by}
          options={BY.map((id) => ({ id, label: t(`editor.fields.by.${id}`) }))}
          isDisabled={readOnly}
          onChange={(by) => {
            onMatch(matcherOf(by, card.match), false);
          }}
        />
        <div className={cx(styles['value'])} data-part="match">
          <MatchValue
            card={card}
            names={p.names}
            refs={p.refs}
            error={matchMessage ?? saveError}
            readOnly={readOnly}
            onMatch={onMatch}
          />
        </div>
        <span
          className={cx(styles['chip'])}
          data-match-chip=""
          data-none={matched?.length === 0 ? '' : undefined}
          title={matched?.map((f) => f.shownName).join(', ')}
        >
          {matched === null || matched.length === 0 ? null : (
            <span className={cx(styles['dots'])} aria-hidden="true">
              {hues.map((h) => (
                <i key={h} data-hue={h} />
              ))}
            </span>
          )}
          {matched === null
            ? '—'
            : matched.length === 0
              ? t('editor.fields.matchesNone')
              : t('editor.fields.matches', { n: matched.length })}
        </span>
        <MenuTrigger>
          <IconButton
            icon="ellipsis"
            aria-label={t('editor.fields.menu', { n })}
            isDisabled={readOnly}
            data-part="menu"
          />
          <Popover placement="bottom end">
            <Menu
              aria-label={t('editor.fields.menu', { n })}
              onAction={(key) => {
                p.onAction(card.id, key as CardAction);
              }}
            >
              <MenuItem id="up" isDisabled={p.index === 0}>
                {t('editor.fields.moveUp')}
              </MenuItem>
              <MenuItem id="down" isDisabled={n === p.count}>
                {t('editor.fields.moveDown')}
              </MenuItem>
              <MenuItem id="duplicate" isDisabled={p.count >= MAX_FIELD_OVERRIDES}>
                {t('editor.fields.duplicate')}
              </MenuItem>
              <MenuItem id="remove">{t('editor.fields.remove')}</MenuItem>
            </Menu>
          </Popover>
        </MenuTrigger>
      </div>
      {invalid && !draft && (
        <p className={cx(styles['note'])}>{t('editor.fields.keeps', { name: kept })}</p>
      )}
      {shown.length > 0 && (
        <div className={cx(styles['props'])}>
          {shown.map((id) => (
            <div key={id} className={cx(styles['prop'])} data-part={id}>
              <PropControl
                id={id}
                set={card.set}
                check={(next) => propError(vis, 'override', next)}
                saveError={
                  p.errorAt(`/set/${id}`) ?? (id === 'unit' ? p.errorAt('/set/unit/suffix') : null)
                }
                readOnly={readOnly}
                onSet={(set, typing) => {
                  // A cleared property stays on the card, without a value.
                  p.onCard({ ...card, set, rows: [...new Set([...card.rows, id])] }, typing);
                }}
              />
              <IconButton
                icon="x"
                aria-label={t('editor.fields.removeProperty', { name: propName(id) })}
                className={cx(styles['drop'])}
                isDisabled={readOnly}
                onPress={() => {
                  const rows = card.rows.filter((x) => x !== id);
                  p.onCard({ ...card, set: withoutProp(card.set, id), rows }, false);
                  p.onFocus(card.id, 'add');
                }}
              />
            </div>
          ))}
        </div>
      )}
      {(addable.length > 0 || note !== null) && (
        <div className={cx(styles['foot'])}>
          {addable.length > 0 && (
            <MenuTrigger>
              <Button
                variant="ghost"
                className={cx(styles['add'])}
                isDisabled={readOnly}
                data-part="add"
                {...(note === null ? {} : { 'aria-describedby': noteId })}
              >
                <Icon name="plus" />
                {t('editor.fields.addProperty')}
              </Button>
              <Popover placement="bottom start">
                <Menu aria-label={t('editor.fields.addProperty')}>
                  {standard.length > 0 && (
                    <MenuSection title={t('editor.fields.group.standard')}>
                      {standard.map(item)}
                    </MenuSection>
                  )}
                  {addable.includes('axisPlacement') && (
                    <MenuSection title={t('editor.fields.group.axis')}>
                      {item('axisPlacement')}
                    </MenuSection>
                  )}
                </Menu>
              </Popover>
            </MenuTrigger>
          )}
          {note}
        </div>
      )}
    </div>
  );
}

/** The matcher member that holds the value of kind `by`. */
const matchMember = (by: By): string => (by === 'regex' ? 'pattern' : by === 'query' ? 'ref' : by);

export const FieldsSection = memo(function FieldsSection(p: FieldsSectionProps): JSX.Element {
  const { vis, cards, fields, readOnly, onCards, onVis } = p;
  const kind = vis.kind === 'stat' ? 'stat' : 'line';
  const headerId = useId();
  const allId = useId();
  const root = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(true);
  const [removed, setRemoved] = useState<{ card: FieldCard; at: number } | null>(null);
  const { text: said, announce } = usePoliteAnnouncer();
  // Where the focus goes after an action, once its render is on screen; `menu`: a menu asked, which
  // gives the focus back to its own button as it closes.
  const target = useRef<{ readonly sel: string; readonly menu: boolean } | null>(null);
  const focusOn = useCallback((id: number, part: string, menu = false): void => {
    target.current = { sel: `[data-card="${String(id)}"] [data-part="${part}"]`, menu };
  }, []);
  // The closing question goes to the first draft: to what it lacks.
  useEffect(() => {
    const draft = p.asked ? cards.find(isDraft) : undefined;
    if (draft === undefined) return;
    focusOn(draft.id, draft.valid === null ? 'match' : (draft.rows[0] ?? 'add'));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per question
  }, [p.asked]);
  useEffect(() => {
    const to = target.current;
    if (to === null) return;
    target.current = null;
    const go = (): void => {
      const el = root.current?.querySelector<HTMLElement>(to.sel);
      (el?.matches('button') === true
        ? el
        : el?.querySelector<HTMLElement>('input, button')
      )?.focus();
    };
    if (to.menu) requestAnimationFrame(() => setTimeout(go, 0));
    else go();
  });
  const [seenAsked, setSeenAsked] = useState(false);
  if (seenAsked !== p.asked) {
    setSeenAsked(p.asked);
    if (p.asked) setOpen(true);
  }

  /** The cards and what they store; `typing` for a keystroke. */
  const commit = (next: readonly FieldCard[], typing = false): void => {
    const fitted = next.map((c) => fitCard(c, kind));
    onCards(fitted);
    const overrides = overridesOf(fitted);
    if (sameOverrides(overrides, vis.fields?.overrides ?? [])) return;
    onVis(
      withFieldConfig(vis, { overrides: [...overrides] }),
      typing ? { typing: true } : undefined,
    );
  };
  const names = useMemo(() => [...new Set((fields ?? []).map((f) => f.shownName))], [fields]);
  const matched = useMemo(
    () => (fields === null ? null : matchedFields(vis, cards, fields)),
    [vis, cards, fields],
  );
  // A scale or a state colours the chart then, not the series.
  const bySeries =
    vis.options?.colourBy !== 'value' &&
    vis.options?.colourBy !== 'thresholds' &&
    !(kind === 'stat' && vis.thresholds !== undefined);
  const full = cards.length >= MAX_FIELD_OVERRIDES;

  const add = (): void => {
    const taken = new Set(cards.map((c) => c.match.name));
    const name = names.find((x) => !taken.has(x)) ?? '';
    const match: FieldMatcher = { by: 'name', name };
    const card = newCard(match, name === '' ? null : match);
    setOpen(true);
    setRemoved(null);
    commit([...cards, card]);
    focusOn(card.id, 'match');
  };
  const onAction = (id: number, action: CardAction): void => {
    const i = cards.findIndex((c) => c.id === id);
    const card = cards[i];
    if (card === undefined) return;
    if (action === 'remove') {
      setRemoved({ card, at: i });
      commit(cards.filter((c) => c !== card));
      target.current = { sel: '[data-part="undo"]', menu: true };
      return;
    }
    setRemoved(null);
    if (action === 'duplicate') {
      const copy = { ...card, id: newCard(card.match).id };
      commit([...cards.slice(0, i + 1), copy, ...cards.slice(i + 1)]);
      focusOn(copy.id, 'match', true);
      return;
    }
    const by = action === 'up' ? -1 : 1;
    commit(moveCard(cards, i, by));
    announce(t('editor.fields.moved', { n: i + by + 1, total: cards.length }));
    focusOn(id, 'menu', true);
  };
  const undo = (): void => {
    if (removed === null) return;
    commit([...cards.slice(0, removed.at), removed.card, ...cards.slice(removed.at)]);
    focusOn(removed.card.id, 'menu');
    setRemoved(null);
  };
  const refusal = p.errorAt('');
  const defaults: FieldProps = vis.fields?.defaults ?? {};
  const items: ReactNode[] = cards.map((card, i) => {
    const draft = isDraft(card);
    // Its place among the stored overrides.
    const at = `/overrides/${String(overridesOf(cards.slice(0, i)).length)}`;
    return (
      <Card
        key={card.id}
        card={card}
        index={i}
        count={cards.length}
        vis={vis}
        matched={card.valid === null ? null : (matched?.[i] ?? null)}
        bySeries={bySeries}
        names={names}
        refs={p.refs}
        errorAt={(suffix) => (draft ? null : p.errorAt(`${at}${suffix}`))}
        readOnly={readOnly}
        asked={p.asked}
        onCard={(next, typing) => {
          commit(
            cards.map((c) => (c.id === next.id ? next : c)),
            typing,
          );
        }}
        onAction={onAction}
        onFocus={focusOn}
      />
    );
  });
  if (removed !== null) {
    const name = matchText(removed.card.match);
    void items.splice(
      Math.min(removed.at, items.length),
      0,
      <div key="removed" className={cx(styles['removed'])}>
        <span>
          {name === '' ? t('editor.fields.removedNew') : t('editor.fields.removed', { name })}
        </span>
        <Button
          variant="ghost"
          className={cx(styles['add'])}
          isDisabled={readOnly}
          data-part="undo"
          onPress={undo}
        >
          {t('editor.fields.undo')}
        </Button>
      </div>,
    );
  }

  return (
    <section
      ref={root}
      className={cx(section['section'])}
      aria-labelledby={headerId}
      data-overrides-section=""
      data-open={open ? '' : undefined}
    >
      <div className={cx(styles['header'])}>
        <h3 className={cx(section['header'], styles['title'])}>
          <button
            type="button"
            id={headerId}
            className={cx(section['toggle'])}
            aria-expanded={open}
            onClick={() => {
              setOpen((x) => !x);
            }}
          >
            <span className={cx(section['chevron'])} aria-hidden="true" />
            {t('editor.fields.section')}
          </button>
        </h3>
        {cards.length > 0 && (
          <span className={cx(styles['count'])} aria-hidden="true">
            {cards.length}
          </span>
        )}
        <Button
          variant="ghost"
          className={cx(styles['add'])}
          isDisabled={readOnly || full}
          onPress={add}
        >
          <Icon name="plus" />
          {t('editor.fields.add')}
        </Button>
      </div>
      {refusal !== null && (
        <p className={cx(section['refusal'])} role="status">
          {refusal}
        </p>
      )}
      {open && (
        <div className={cx(section['body'])}>
          <div role="group" aria-labelledby={allId} className={cx(styles['card'], styles['all'])}>
            <p className={cx(styles['allTitle'])}>
              <span id={allId}>{t(`editor.fields.all.${kind}`)}</span>
              <span className={cx(styles['note'])}>{t('editor.fields.allHint')}</span>
            </p>
            <div className={cx(styles['props'])}>
              {propsOf(vis.kind, 'defaults').map((id) => (
                <div key={id} className={cx(styles['prop'])}>
                  <PropControl
                    id={id}
                    set={defaults}
                    check={(next) => propError(vis, 'defaults', next)}
                    saveError={p.errorAt(`/defaults/${id}`)}
                    readOnly={readOnly}
                    onSet={(next, typing) => {
                      onVis(
                        withFieldConfig(vis, { defaults: next }),
                        typing ? { typing: true } : undefined,
                      );
                    }}
                  />
                </div>
              ))}
            </div>
          </div>
          {items}
          {items.length === 0 && (
            <p className={cx(styles['note'])}>{t(`editor.fields.empty.${kind}`)}</p>
          )}
          {cards.length > 1 && !full && (
            <p className={cx(styles['note'])}>{t('editor.fields.order')}</p>
          )}
          {full && (
            <p className={cx(styles['note'])} role="status">
              {t('editor.fields.full', { n: MAX_FIELD_OVERRIDES })}
            </p>
          )}
          <p className={cx(section['srOnly'])} aria-live="polite">
            {said}
          </p>
        </div>
      )}
    </section>
  );
});
