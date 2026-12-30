/**
 * The panel editor's Overrides section (#565 part A; T28 §4.2, VIZ-140, VIZ-144) on a panel of a kind
 * with fields (`FIELD_KINDS`): the defaults of every field, then one card per override of chosen fields, in the order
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
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { DataPanelSpec, FieldMatcher, FieldProps, VisOptions } from '../../api/types';
import { colourModes, MAX_FIELD_OVERRIDES, PERCENT_KINDS, tokensOf } from '../../boards/fields';
import {
  moveHeld,
  putHeld,
  takeHeld,
  type HeldFields,
  type HeldOverride,
} from '../../boards/heldFields';
import {
  apartFrom,
  fitCard,
  inheritedStyles,
  isDraft,
  knownMatcher,
  newerIn,
  newerProps,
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
} from '../../boards/fieldsEditor';
import { valuesNow, type FieldValues } from '../../boards/fieldValues';
import { judgesOf, percentRange } from '../../boards/fieldJudges';
import { holdsOf, mapsElsewhere, readsOf, showsMean } from '../../boards/mappingNotes';
import { seriesColourIndex } from '../../engine/canvas2d/seriesColour';
import { canonicalJson } from '../../boards/spec';
import { tp } from '../../boards/t';
import { t } from '../../i18n/t';
import { usePoliteAnnouncer } from '../../kit/announce';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { Select } from '../../kit/Select';
import { SuggestField } from '../../kit/SuggestField';
import { fieldsKindOf, resolveFields, type FieldInfo, type FieldsKind } from '../../vis/fields';
import { tileColours, withDistinct } from '../../vis/distinctColours';
import type { TileScales, ValueRange } from '../../engine/api';
import { unitLabel } from '../../i18n/format';
import { rated, unitOf, type PanelUnit } from '../../vis/units';
import { unitName } from './UnitField';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './FieldsSection.module.css';
import { hasStates } from '../../vis/mappedLooks';
import { hasThresholds } from '../../vis/thresholds';
import { colourNote } from './colourNote';
import { hasOwnControl, PropControl, propName, usePropEdits } from './FieldControls';
import { MappingDraftsContext, type Owner } from './mappingDrafts';
import { MappingsField } from './MappingsField';
import { TextControl } from './StyleFields';
import { FIRST_STEPS, ThresholdsField } from './ThresholdsField';
import { OwnStyle } from './OwnStyle';
import section from './StyleSection.module.css';

type Vis = DataPanelSpec['vis'];
type By = FieldMatcher['by'];

export interface FieldsSectionProps {
  /** The vis of a panel of a kind with fields (`FIELD_KINDS`). */
  readonly vis: Vis;
  /** The panel's title, where a stat's tiles take their colour from it (`calmIndex`); else empty. */
  readonly title: string;
  /** The cards (`useFieldCards`): the stored overrides and the drafts between them. */
  readonly cards: readonly FieldCard[];
  /** The next cards, of a panel of `kind`. */
  readonly onCards: (next: readonly FieldCard[], kind: Vis['kind']) => void;
  /** The preview's fields, as the matchers read them (`fieldInfosOf`); null before a result. */
  readonly fields: readonly FieldInfo[] | null;
  /** Their values, which the mappings offer; null before a result. */
  readonly values?: FieldValues | null;
  /** The refs in use. */
  readonly refs: readonly string[];
  /** Save errors under the panel's `/vis/fields`, mapped. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  /** The user asked to close the editor while a card is a draft. */
  readonly asked: boolean;
  /** A card to go to, on its name: the Columns list asked for it (a new object each time). */
  readonly goTo?: { readonly card: number } | null;
  /** The focus is on its way there: `goTo` is used up. */
  readonly onWent?: () => void;
  /** The query's missing-data default from the preview's answer; null before one. */
  readonly implicitNulls: 'gap' | 'zero' | null;
  /** The scales the preview draws: a tile's Min and Max show its range where it has none; else null. */
  readonly scales: { readonly all: ValueRange; readonly own?: TileScales | undefined } | null;
  /** What the panel's kind refuses of its overrides (#565): goes and comes back with its card. */
  readonly held: HeldFields | null;
  /** A valid edit; `typing` when it came from a keystroke in a text field; `held` when it changed. */
  readonly onVis: (next: Vis, o?: { typing?: true; held?: HeldFields | null }) => void;
}

const BY: readonly By[] = ['name', 'regex', 'type', 'query'];
const TYPES = ['number', 'string', 'time', 'boolean'] as const;
/** The most colours a card shows of its fields. */
const MAX_HUES = 4;

/** The texts that name what the kind's fields are: series, tiles, columns, bars or slices. */
const kindText = (
  id: 'all' | 'closingMatch' | 'draftMatch' | 'empty' | 'matchesNone' | 'with',
  kind: FieldsKind,
): string => {
  switch (kind) {
    case 'line':
      return t(`editor.fields.${id}.line`);
    case 'stat':
    case 'tiles':
      return t(`editor.fields.${id}.stat`);
    default:
      return tp(`editor.fields.${id}.${kind}`);
  }
};

/**
 * Which of the panel's settings do not apply to a card's tiles, and why; null when all do. The units are
 * compared at the rate of each tile's query, as the drawing does (`ownScales`).
 */
function apartText(vis: Vis, set: FieldProps, matched: readonly FieldInfo[] | null): string | null {
  const of = (matched ?? []).map((f) => f.source.rateApplied);
  const rates = of.length === 0 ? [false] : of;
  const rate = rates.find((r) => apartFrom(vis, set, r).length > 0);
  if (rate === undefined) return null;
  const some = rates.some((r) => apartFrom(vis, set, r).length === 0);
  const names = apartFrom(vis, set, rate).map((id) => tp(`editor.fields.apart.${id}`));
  const [a, b, c] = names;
  if (a === undefined || vis.unit === undefined || set.unit === undefined) return null;
  const what =
    b === undefined
      ? a
      : c === undefined
        ? tp('editor.fields.apart.two', { a, b })
        : tp('editor.fields.apart.three', { a, b, c });
  // Two units can have one sign, as the two of percent.
  const signOf = (u: PanelUnit): string | null => unitLabel(rate ? rated(unitOf(u)) : unitOf(u));
  const sign = signOf(vis.unit);
  const unit = sign === null || sign === signOf(set.unit) ? unitName(vis.unit) : sign;
  const one = names.length === 1 && what === tp('editor.fields.apart.target');
  const id = one ? 'one' : 'many';
  return tp(`editor.fields.apart.${id}${some ? 'Some' : ''}`, { what, unit });
}

/** The colours of `fields` in the chart (1 to 8), each once, in order; a bar by its value has none (null). */
function huesOf(
  fields: readonly FieldInfo[],
  given: ReadonlyMap<string, number | null>,
): readonly number[] {
  const all = fields.flatMap((f) => {
    const i = given.get(f.key);
    return i === null ? [] : [(i ?? seriesColourIndex(f)) + 1];
  });
  return [...new Set(all)].slice(0, MAX_HUES);
}

/** Says that a newer version set something here, as an error once a save was refused for it. */
function NewerNote(p: { readonly refused: boolean }): JSX.Element {
  return (
    <p
      className={cx(styles['note'], p.refused && styles['refused'])}
      role={p.refused ? 'alert' : undefined}
    >
      {t('editor.fields.newer')}
    </p>
  );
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
  const items = useMemo(() => p.names.map((text) => ({ id: text, text })), [p.names]);
  // A newer version's kind of matcher: said, and stored again as it is.
  if (!knownMatcher(match.by)) {
    return (
      <p className={cx(styles['note'], styles['unknown'])}>{t('editor.fields.unknownMatch')}</p>
    );
  }
  const label = t(`editor.fields.by.${match.by}`);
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

/** Whose mappings a card's are: another card of the same matcher takes over what was typed on it. */
const ownerOf = (c: FieldCard): Owner => ({
  id: String(c.id),
  about: canonicalJson(c.valid ?? c.match),
});

function Card(p: {
  readonly card: FieldCard;
  readonly index: number;
  readonly count: number;
  readonly vis: Vis;
  /** The preview's fields this card selects; null before a result. */
  readonly matched: readonly FieldInfo[] | null;
  /** The colours of their own that the fields have, 0..7 by key (T28-004). */
  readonly given: ReadonlyMap<string, number | null>;
  /** The chart colours its fields by series. */
  readonly bySeries: boolean;
  /** What its series are drawn with without it (`inheritedStyles`). */
  readonly inherited: readonly VisOptions[];
  readonly implicitNulls: 'gap' | 'zero' | null;
  readonly scales: FieldsSectionProps['scales'];
  readonly values: FieldValues | null;
  /** Mappings of the defaults or of a card before it apply to its fields. */
  readonly mappedBefore: boolean;
  /** A close asks about something typed in it: the section opens. */
  readonly onAsked: () => void;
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
  const kind = fieldsKindOf(vis.kind);
  const known = knownMatcher(card.match.by);
  // While the matcher is edited: its count is read out, and an emptied field goes back to `before`.
  const [editing, setEditing] = useState(false);
  const before = useRef<FieldMatcher | null>(null);
  const edits = usePropEdits({
    set: card.set,
    // Those of the thresholds are under them, as in the panel's: a number that is being typed holds nothing else up.
    check: (next) => propError(vis, 'override', withoutProp(next, 'thresholds')),
    onSet: (set, typing, removed) => {
      // A cleared property stays on the card, without a value; a removed one goes.
      p.onCard({ ...card, set, rows: shown.filter((id) => id !== removed) }, typing);
    },
  });
  const noteId = useId();
  const draft = isDraft(card);
  const name = matchText(card.match);
  const kept = card.valid === null ? '' : matchText(card.valid);
  const invalid = card.valid !== card.match;
  const offered = propsOf(vis.kind, 'override');
  const shown = offered.filter((id) => card.set[id] !== undefined || card.rows.includes(id));
  const fields = shown.filter((id) => !hasOwnControl(id));
  const addable = offered.filter((id) => !shown.includes(id));
  const newer = newerIn(card);
  const apart = apartText(vis, card.set, matched);
  // The range that the card's one tile has now: several have several.
  const only = matched?.length === 1 ? matched[0] : undefined;
  const range =
    p.scales === null
      ? undefined
      : only === undefined
        ? null
        : (p.scales.own?.[only.key]?.scale ?? p.scales.all);
  const { values } = p;
  const holds = holdsOf(vis.kind, matched ?? []);
  const drafts = useContext(MappingDraftsContext);
  const owner = ownerOf(card);
  const number = matched?.find((f) => f.type === 'number');
  const now = useMemo(
    () => (matched === null ? [] : valuesNow(values, new Set(matched.map((f) => f.key)))),
    [values, matched],
  );
  const judges = useMemo(() => judgesOf(vis, matched ?? [], card.set), [vis, matched, card.set]);
  const percent = useMemo(
    () =>
      PERCENT_KINDS.includes(vis.kind) ? percentRange(vis, matched ?? [], card.set) : undefined,
    [vis, matched, card.set],
  );
  // The panel's percents are of limits that this card gives its fields, or takes from them.
  const noPercent =
    card.set.thresholds === undefined &&
    vis.thresholds?.mode === 'percent' &&
    [card.set.unit, card.set.min, card.set.max].some((x) => x !== undefined) &&
    typeof percent === 'string'
      ? tp(`thresholds.${percent}Here`)
      : null;
  const hues = matched === null || !p.bySeries ? [] : huesOf(matched, p.given);
  const onMatch = (match: FieldMatcher, typing: boolean): void => {
    const ok = matchError(vis, match) === null;
    const last = typing && matchText(match) === '' ? (before.current ?? card.valid) : card.valid;
    p.onCard({ ...card, match, valid: ok ? match : draft ? null : last }, typing);
  };
  const matchMessage = !invalid || name === '' ? null : matchError(vis, card.match);
  const saveError = p.errorAt('/match') ?? p.errorAt(`/match/${matchMember(card.match.by)}`);
  const note =
    p.asked && draft ? (
      <p id={noteId} role="alert" className={cx(styles['closing'])}>
        {card.valid === null ? kindText('closingMatch', kind) : t('editor.fields.closing')}
      </p>
    ) : draft ? (
      <p id={noteId} className={cx(styles['note'])}>
        {card.valid === null ? kindText('draftMatch', kind) : t('editor.fields.draft')}
      </p>
    ) : null;
  return (
    <div
      role="group"
      aria-label={
        name === '' ? t('editor.fields.card', { n }) : t('editor.fields.cardOf', { n, name })
      }
      className={cx(styles['card'])}
      data-card={card.id}
      data-hue={hues[0]}
      data-draft={draft ? '' : undefined}
    >
      <span className={cx(styles['rail'])} aria-hidden="true">
        {hues.map((h) => (
          <i key={h} data-hue={h} />
        ))}
      </span>
      <div className={cx(styles['head'])}>
        <Select<By>
          label={kindText('with', kind)}
          value={known ? card.match.by : null}
          placeholder={t('editor.fields.choose')}
          options={BY.map((id) => ({ id, label: t(`editor.fields.by.${id}`) }))}
          isDisabled={readOnly}
          onChange={(by) => {
            onMatch(matcherOf(by, card.match, card.valid), false);
          }}
        />
        <div
          className={cx(styles['value'])}
          data-part="match"
          role="presentation"
          onFocus={() => {
            if (!editing) before.current = card.valid;
            setEditing(true);
          }}
          onBlur={() => {
            setEditing(false);
          }}
        >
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
          aria-live={editing ? 'polite' : 'off'}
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
          {matched === null || !known
            ? '—'
            : matched.length === 0
              ? kindText('matchesNone', kind)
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
        <p className={cx(styles['note'])}>
          {kept === '' ? t('editor.fields.unknownMatch') : t('editor.fields.keeps', { name: kept })}
        </p>
      )}
      {fields.length > 0 && (
        <div className={cx(styles['props'])}>
          {fields.map((id) => (
            <div
              key={id}
              className={cx(
                styles['prop'],
                id === 'axisPlacement' && styles['fit'],
                id === 'colour' && styles['wide'],
              )}
              data-part={id}
            >
              <PropControl
                id={id}
                set={card.set}
                column={kind === 'table'}
                {...(id === 'colour'
                  ? {
                      tokens: tokensOf(vis.kind),
                      byValue: colourModes(vis.kind).includes('value'),
                      note: colourNote(vis, judges.length > 0 || hasThresholds(vis, card.set)),
                    }
                  : {})}
                {...(kind === 'table' && id === 'displayName'
                  ? { placeholder: only?.shownName ?? '' }
                  : {})}
                {...((id === 'min' || id === 'max') && range !== undefined
                  ? { placeholder: range === null ? '' : String(Number(range[id].toPrecision(6))) }
                  : {})}
                error={
                  edits.errorOf(id) ??
                  p.errorAt(`/set/${id}`) ??
                  (id === 'unit' ? p.errorAt('/set/unit/suffix') : null)
                }
                readOnly={readOnly}
                onCommit={edits.commit}
              />
              <IconButton
                icon="x"
                aria-label={t('editor.fields.removeProperty', { name: propName(id) })}
                className={cx(styles['drop'])}
                isDisabled={readOnly}
                onPress={() => {
                  edits.remove(id);
                  p.onFocus(card.id, 'add');
                }}
              />
            </div>
          ))}
        </div>
      )}
      {card.set.thresholds !== undefined && offered.includes('thresholds') && (
        <div className={cx(styles['mapped'])} data-part="thresholds">
          <div className={cx(styles['styleHead'])}>
            <span className={cx(styles['styleName'])}>{propName('thresholds')}</span>
            <IconButton
              icon="x"
              aria-label={t('editor.fields.removeProperty', { name: propName('thresholds') })}
              className={cx(styles['styleDrop'])}
              isDisabled={readOnly}
              onPress={() => {
                edits.remove('thresholds');
                p.onFocus(card.id, 'add');
              }}
            />
          </div>
          <ThresholdsField
            own
            value={card.set.thresholds}
            onChange={(thresholds) => {
              if (thresholds !== undefined) {
                p.onCard({ ...card, set: { ...card.set, thresholds } }, false);
                return;
              }
              // The last step goes with the property.
              edits.remove('thresholds');
              p.onFocus(card.id, 'add');
            }}
            errorAt={(suffix) => p.errorAt(`/set/thresholds${suffix}`)}
            unit={readsOf(vis, number, card.set)?.unit ?? { kind: 'none' }}
            readOnly={readOnly}
            {...(percent === undefined ? {} : { percent })}
          />
        </div>
      )}
      {noPercent !== null && (
        <p className={cx(styles['note'])} data-no-percent="">
          {noPercent}
        </p>
      )}
      {shown.includes('mappings') && (
        <div className={cx(styles['mapped'])}>
          <div className={cx(styles['styleHead'])}>
            <span className={cx(styles['styleName'])}>{propName('mappings')}</span>
            <IconButton
              icon="x"
              aria-label={t('editor.fields.removeProperty', { name: propName('mappings') })}
              className={cx(styles['styleDrop'])}
              isDisabled={readOnly}
              onPress={() => {
                // What is typed goes with the property.
                drafts?.keep(owner, null);
                edits.remove('mappings');
                p.onFocus(card.id, 'add');
              }}
            />
          </div>
          <MappingsField
            kind={vis.kind}
            at="card"
            owner={owner}
            value={card.set.mappings}
            holds={holds}
            inherited={p.mappedBefore}
            reads={holds === 'texts' ? null : readsOf(vis, number, card.set)}
            thresholds={judges}
            mean={showsMean(vis, only?.key)}
            now={now}
            counted={values?.counted === true}
            errorAt={(suffix) =>
              (suffix === '' ? edits.errorOf('mappings') : null) ??
              p.errorAt(`/set/mappings${suffix}`)
            }
            readOnly={readOnly}
            onAsked={p.onAsked}
            onChange={(next, typing) => {
              edits.commit('mappings', next ?? null, typing);
            }}
          />
        </div>
      )}
      {shown.includes('style') && (
        <OwnStyle
          options={card.set.style}
          inherited={p.inherited}
          implicitNulls={p.implicitNulls}
          readOnly={readOnly}
          errorAt={(suffix) => p.errorAt(`/set/style${suffix}`)}
          write={(style, typing) => {
            const next =
              style === undefined ? withoutProp(card.set, 'style') : { ...card.set, style };
            const refused = propError(vis, 'override', next);
            if (refused === null) edits.commit('style', style ?? null, typing);
            return refused;
          }}
          onRemove={() => {
            edits.remove('style');
            p.onFocus(card.id, 'add');
          }}
        />
      )}
      {apart !== null && (
        <p className={cx(styles['note'])} data-unit-apart="">
          {apart}
        </p>
      )}
      {newer.length > 0 && <NewerNote refused={newer.some((s) => p.errorAt(s) !== null)} />}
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
                  {oneUnit(kind, vis) !== null && (
                    <MenuItem id="unit" isDisabled>
                      {propName('unit')}
                    </MenuItem>
                  )}
                  {addable.map((id) => (
                    <MenuItem
                      key={id}
                      id={id}
                      onAction={() => {
                        // Thresholds of its own start as the panel's.
                        const set =
                          id === 'thresholds'
                            ? { ...card.set, thresholds: vis.thresholds ?? FIRST_STEPS }
                            : card.set;
                        p.onCard({ ...card, set, rows: [...card.rows, id] }, false);
                        p.onFocus(card.id, id, true);
                      }}
                    >
                      {propName(id)}
                    </MenuItem>
                  ))}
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

/** Why the bars or slices of `vis` have no unit of their own (T28-003); null where they can. */
const oneUnit = (kind: FieldsKind, vis: Vis): string | null =>
  (kind === 'bars' || kind === 'slices') && !propsOf(vis.kind, 'override').includes('unit')
    ? tp(`editor.fields.oneUnit.${kind}`)
    : null;

/** The matcher member that holds the value of kind `by`. */
const matchMember = (by: By): string => (by === 'regex' ? 'pattern' : by === 'query' ? 'ref' : by);

/** The cards that store an override, by id. */
const storedIds = (cards: readonly FieldCard[]): number[] =>
  cards.flatMap((c) => (isDraft(c) ? [] : [c.id]));

export const FieldsSection = memo(function FieldsSection(p: FieldsSectionProps): JSX.Element {
  const { vis, title, cards, fields, readOnly, onCards, onVis } = p;
  const kind = fieldsKindOf(vis.kind);
  const headerId = useId();
  const allId = useId();
  const root = useRef<HTMLElement>(null);
  const drafts = useContext(MappingDraftsContext);
  const [open, setOpen] = useState(true);
  const unfold = useCallback((): void => {
    setOpen(true);
  }, []);
  const [removed, setRemoved] = useState<{
    readonly card: FieldCard;
    readonly at: number;
    readonly part: HeldOverride | null;
    /** What was held before, and what of it was left. */
    readonly held: HeldFields | null;
    readonly left: HeldFields | null;
  } | null>(null);
  const { text: said, announce } = usePoliteAnnouncer();
  // Where the focus goes after an action, once its render is on screen; `menu`: a menu asked, which
  // gives the focus back to its own button as it closes.
  const target = useRef<{ readonly sel: string; readonly menu: boolean } | null>(null);
  const later = useRef({ frame: 0, timer: 0 });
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
  // The Columns list's card: on its name.
  const { goTo = null, onWent } = p;
  useEffect(() => {
    if (goTo === null) return;
    focusOn(goTo.card, 'displayName');
    onWent?.();
  }, [goTo, focusOn, onWent]);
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
    if (!to.menu) {
      go();
      return;
    }
    cancelAnimationFrame(later.current.frame);
    window.clearTimeout(later.current.timer);
    later.current.frame = requestAnimationFrame(() => {
      later.current.timer = window.setTimeout(() => {
        // A menu that was opened since has the focus, and would close without it.
        if (root.current?.querySelector('[aria-haspopup][aria-expanded="true"]') == null) go();
      }, 0);
    });
  });
  useEffect(() => {
    const at = later.current;
    return () => {
      cancelAnimationFrame(at.frame);
      window.clearTimeout(at.timer);
    };
  }, []);
  const [seenGoTo, setSeenGoTo] = useState(goTo);
  if (seenGoTo !== goTo) {
    setSeenGoTo(goTo);
    if (goTo !== null) setOpen(true);
  }
  const [seenAsked, setSeenAsked] = useState(false);
  if (seenAsked !== p.asked) {
    setSeenAsked(p.asked);
    if (p.asked) setOpen(true);
  }

  /**
   * The cards and what they store; `typing` for a keystroke. `held` goes along with them (`moveHeld`),
   * or is as given with `exact`; returned.
   */
  const commit = (
    next: readonly FieldCard[],
    typing = false,
    from: HeldFields | null = p.held,
    exact = false,
  ): HeldFields | null => {
    const fitted = next.map((c) => fitCard(c, vis.kind));
    onCards(fitted, vis.kind);
    const held = exact ? from : moveHeld(from, storedIds(cards), storedIds(fitted));
    const overrides = overridesOf(fitted);
    const same = sameOverrides(overrides, vis.fields?.overrides ?? []);
    if (same && held === p.held) return held;
    onVis(same ? vis : withFieldConfig(vis, { overrides: [...overrides] }), {
      ...(typing ? { typing } : {}),
      ...(held === p.held ? {} : { held }),
    });
    return held;
  };
  const names = useMemo(() => [...new Set((fields ?? []).map((f) => f.shownName))], [fields]);
  const matched = useMemo(
    () => (fields === null ? null : matchedFields(vis, cards, fields)),
    [vis, cards, fields],
  );
  const given = useMemo(() => {
    const all = resolveFields(vis, kind, fields ?? []).map(({ key, colour, byValue }, i) => ({
      key,
      labels: fields?.[i]?.labels ?? {},
      beyond: fields?.[i]?.beyond ?? false,
      ...(colour === undefined ? {} : { colourIndex: colour }),
      ...(byValue === undefined ? {} : { byValue }),
    }));
    // Those beside a chosen colour give way to it, as they are drawn.
    return kind === 'stat'
      ? tileColours(all, title)
      : new Map(
          withDistinct(all).map((x) => [x.key, x.byValue === true ? null : seriesColourIndex(x)]),
        );
  }, [vis, kind, fields, title]);
  const inherited = useMemo(() => inheritedStyles(vis, cards, fields), [vis, cards, fields]);
  // A scale or a state colours the chart then, not the series.
  const bySeries =
    vis.options?.colourBy !== 'value' &&
    vis.options?.colourBy !== 'thresholds' &&
    // A table has no colour of a column's own.
    kind !== 'table' &&
    // A state colours these.
    !(kind !== 'line' && hasStates(vis));
  const full = cards.length >= MAX_FIELD_OVERRIDES;
  // Which cards' fields have mappings without the card: only where one shows its own.
  const mappedBefore = useMemo(
    () =>
      cards.map(
        (c, i) =>
          (c.set.mappings !== undefined || c.rows.includes('mappings')) &&
          mapsElsewhere(vis, overridesOf(cards.slice(0, i)), matched?.[i] ?? []),
      ),
    [vis, cards, matched],
  );

  const add = (): void => {
    const taken = new Set(cards.map((c) => c.match.name));
    // The first name no card has; one that no validator takes (too long) is not offered.
    const name =
      names.find((x) => !taken.has(x) && matchError(vis, { by: 'name', name: x }) === null) ?? '';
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
      // Only Undo brings back what is typed for its mappings, no other card of its name.
      drafts?.onlyFor(String(card.id));
      // What its kind refuses goes with the card, and comes back with it.
      const place = isDraft(card) ? null : storedIds(cards.slice(0, i)).length;
      const { held, part } = takeHeld(p.held, place, card.id);
      const left = commit(
        cards.filter((c) => c !== card),
        false,
        held,
      );
      setRemoved({ card, at: i, part, held: p.held, left });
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
    const next = [...cards.slice(0, removed.at), removed.card, ...cards.slice(removed.at)];
    // Nothing else changed what is held: exactly as before. Else its part goes to its new place.
    if (removed.left !== null && removed.left === p.held) commit(next, false, removed.held, true);
    else {
      const { part } = removed;
      const held = moveHeld(p.held, storedIds(cards), storedIds(next));
      const at = storedIds(cards.slice(0, removed.at)).length;
      commit(next, false, part === null ? held : putHeld(held, part, at), true);
    }
    focusOn(removed.card.id, 'menu');
    setRemoved(null);
  };
  const undoId = useId();
  const refusal = p.errorAt('');
  const defaults: FieldProps = vis.fields?.defaults ?? {};
  const allEdits = usePropEdits({
    set: defaults,
    check: (next) => propError(vis, 'defaults', next),
    onSet: (next, typing) => {
      onVis(withFieldConfig(vis, { defaults: next }), typing ? { typing: true } : undefined);
    },
  });
  const saved = overridesOf(cards).length;
  const newer = [
    ...newerProps(defaults).map((k) => `/defaults/${k}`),
    ...Object.keys(vis.fields ?? {})
      .filter((k) => k !== 'defaults' && k !== 'overrides')
      .map((k) => `/${k}`),
  ];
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
        given={given}
        bySeries={bySeries}
        inherited={inherited[i] ?? []}
        implicitNulls={p.implicitNulls}
        scales={p.scales}
        values={p.values ?? null}
        mappedBefore={mappedBefore[i] === true}
        onAsked={unfold}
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
        <span id={undoId}>
          {name === '' ? t('editor.fields.removedNew') : t('editor.fields.removed', { name })}
        </span>
        <Button
          variant="ghost"
          className={cx(styles['add'])}
          isDisabled={readOnly}
          data-part="undo"
          aria-describedby={undoId}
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
      // The failing colours of a refused field's edge and message.
      className={cx(section['section'], StateEncoding.failing.className)}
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
        {saved > 0 && (
          <span className={cx(styles['count'])} aria-hidden="true" data-override-count="">
            {saved}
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
      <div className={cx(section['body'])} hidden={!open}>
        <div role="group" aria-labelledby={allId} className={cx(styles['card'])}>
          <span className={cx(styles['rail'])} aria-hidden="true" />
          <p className={cx(styles['allTitle'])}>
            <span id={allId}>{kindText('all', kind)}</span>
            <span className={cx(styles['note'])}>{t('editor.fields.allHint')}</span>
          </p>
          <div className={cx(styles['props'])}>
            {propsOf(vis.kind, 'defaults').map(
              (id) =>
                // The mappings have a section of their own.
                !hasOwnControl(id) && (
                  <div
                    key={id}
                    className={cx(styles['prop'], id === 'colour' && styles['wide'])}
                    data-part={id}
                  >
                    <PropControl
                      id={id}
                      set={defaults}
                      {...(id === 'colour'
                        ? {
                            tokens: tokensOf(vis.kind),
                            byValue: colourModes(vis.kind).includes('value'),
                            note:
                              colourNote(vis) ?? (vis.kind === 'stat' ? tp('colour.tiles') : null),
                          }
                        : {})}
                      error={allEdits.errorOf(id) ?? p.errorAt(`/defaults/${id}`)}
                      readOnly={readOnly}
                      onCommit={allEdits.commit}
                    />
                    {id === 'colour' && defaults[id] !== undefined && (
                      <IconButton
                        icon="x"
                        aria-label={t('editor.fields.removeProperty', { name: propName(id) })}
                        className={cx(styles['drop'])}
                        isDisabled={readOnly}
                        onPress={() => {
                          allEdits.commit(id, null, false);
                          // Its button goes with what it removes.
                          root.current
                            ?.querySelector<HTMLElement>(`[data-part="${id}"] input`)
                            ?.focus();
                        }}
                      />
                    )}
                  </div>
                ),
            )}
          </div>
          {newer.length > 0 && <NewerNote refused={newer.some((s) => p.errorAt(s) !== null)} />}
        </div>
        {items}
        {items.length === 0 && <p className={cx(styles['note'])}>{kindText('empty', kind)}</p>}
        {oneUnit(kind, vis) !== null && <p className={cx(styles['note'])}>{oneUnit(kind, vis)}</p>}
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
    </section>
  );
});
