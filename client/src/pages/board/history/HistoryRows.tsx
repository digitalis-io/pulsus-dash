/** The rows of a board's history: a version, the saves of one person in one row, and a move, a deletion or a return. */
import { Fragment, useId, type JSX, type ReactNode } from 'react';
import type { BoardHistoryEvent, BoardVersionInfo } from '../../../api/boardHistory';
import { formatDate, formatHourMinute, formatTime } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { IconButton } from '../../../kit/IconButton';
import { Tooltip } from '../../../kit/Tooltip';
import { AreaGlyph, FolderGlyph } from '../../../shell/tree/FolderGlyph';
import { initials } from '../../../shell/UserMenu';
import { boardHistoryMessages } from '../../../i18n/messages.boardHistory';
import { sentences, together, type Sentence } from './changeText';
import styles from './History.module.css';
import { Mark, Tile, type RowKind } from './Mark';
import { tbh } from './text';

type ChangeList = NonNullable<BoardVersionInfo['changes']>;

export interface RowContext {
  /** The id of who looks. */
  readonly self: string;
  /** The live version; null: the board is deleted. */
  readonly live: number | null;
  readonly now: number;
  readonly timeZone: string;
  readonly isOpen: (saves: readonly BoardVersionInfo[]) => boolean;
  readonly toggle: (saves: readonly BoardVersionInfo[]) => void;
  /** What one version changed, in full. */
  readonly isWhole: (v: BoardVersionInfo) => boolean;
  readonly toggleWhole: (v: BoardVersionInfo) => void;
  /** Asks to restore it; null: nobody may, or the board is deleted. */
  readonly onRestore: ((v: BoardVersionInfo) => void) | null;
}

/** A longer note opens with the row. */
const NOTE_LONG = 60;
const HUES = 6;
/** A person has one of the hues, everywhere the same. */
function hueOf({ id, name }: BoardVersionInfo['author']): string {
  let h = 0;
  for (const c of id ?? name) h = (h * 31 + (c.codePointAt(0) ?? 0)) >>> 0;
  return String((h % HUES) + 1);
}

function Who({ author, context }: Pick<BoardVersionInfo, 'author'> & { context: RowContext }) {
  const isMine = author.id !== undefined && author.id === context.self;
  return (
    <span className={cx(styles['who'])} title={author.name}>
      <span className={cx(styles['person'])} data-hue={hueOf(author)} aria-hidden="true">
        {author.kind === 'service_account' ? (
          <Icon name="key" />
        ) : author.kind === 'system' ? (
          <Icon name="server" />
        ) : (
          initials(author.name)
        )}
      </span>
      <span className={cx(styles['name'])}>{isMine ? tbh('you') : author.name}</span>
    </span>
  );
}

function At({ from, to, context }: { from?: string; to: string; context: RowContext }) {
  const { timeZone: tz } = context;
  const time = (iso: string): string => formatHourMinute(Date.parse(iso), tz);
  const full = (iso: string): string =>
    `${formatDate(Date.parse(iso), tz)}, ${formatTime(Date.parse(iso), tz)}`;
  const isSpan = from !== undefined && time(from) !== time(to);
  return (
    <time
      className={cx(styles['at'])}
      dateTime={to}
      title={from === undefined ? full(to) : `${full(from)} – ${full(to)}`}
    >
      {isSpan ? `${time(from)} – ${time(to)}` : time(to)}
    </time>
  );
}

export function Fact({ s, main = false }: { readonly s: Sentence; readonly main?: boolean }) {
  return (
    <span className={cx(styles['fact'], main && styles['main'])}>
      <Tile part={s.part} />
      <span className={cx(styles['text'])} title={s.text}>
        {s.text}
      </span>
    </span>
  );
}

/** What a version says first, and the sentences that are left to open. */
function saying(
  v: BoardVersionInfo,
  context: RowContext,
): { readonly lead: ReactNode; readonly rest: readonly Sentence[]; readonly kind: RowKind } {
  const all = sentences(v.changes?.items ?? [], context);
  const plain = (text: string): ReactNode => (
    <span className={cx(styles['fact'], styles['main'], styles['plain'])}>
      <span className={cx(styles['text'])} title={text}>
        {text}
      </span>
    </span>
  );
  if (v.source === undefined) return { lead: plain(tbh('shared')), rest: [], kind: 'save' };
  if (v.source === 'restore' || v.restoredFrom !== undefined) {
    const n = v.restoredFrom;
    const text = n === undefined ? tbh('restored.some') : tbh('restored', { n });
    return { lead: plain(text), rest: all, kind: 'restore' };
  }
  if (v.source === 'import' || v.importName !== undefined) {
    const id = v.version === 1 ? 'imported' : 'imported.over';
    const lead = (
      <span className={cx(styles['fact'], styles['main'], styles['plain'])}>
        <span
          className={cx(styles['text'])}
          title={tbh(id, { file: v.importName ?? tbh('import.file') })}
        >
          <Filled id={id} parts={{ file: fileName(v.importName) }} />
        </span>
      </span>
    );
    return { lead, rest: all, kind: 'import' };
  }
  const [first, ...rest] = all;
  if (first !== undefined) return { lead: <Fact s={first} main />, rest, kind: 'save' };
  return { lead: plain(tbh(v.version === 1 ? 'made' : 'unknown')), rest: [], kind: 'save' };
}
const fileName = (name: string | undefined): ReactNode =>
  name === undefined ? tbh('import.file') : <code className={cx(styles['file'])}>{name}</code>;

/** A string of the catalogue with something drawn in place of each `{name}`. */
function Filled({
  id,
  parts,
}: {
  readonly id: keyof typeof boardHistoryMessages;
  readonly parts: Readonly<Record<string, ReactNode>>;
}): JSX.Element {
  const text: string = boardHistoryMessages[id];
  return (
    <>
      {text.split(/\{(\w+)\}/).map((s, i) => (
        <Fragment key={i}>{i % 2 === 0 ? s : parts[s]}</Fragment>
      ))}
    </>
  );
}

/** "and 3 more", or what a restore and an import changed: a button that shows them. */
function More({
  label,
  isOpen,
  controls,
  onPress,
  isSecond = false,
}: {
  readonly label: string;
  readonly isOpen: boolean;
  readonly controls: string;
  readonly onPress: () => void;
  /** The row's first button does the same: this one is for the pointer. */
  readonly isSecond?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      excludeFromTabOrder={isSecond}
      className={cx(styles['more'])}
      aria-expanded={isOpen}
      {...(isOpen ? { 'aria-controls': controls } : {})}
      onPress={onPress}
    >
      {label}
      <Icon name={isOpen ? 'chevron-up' : 'chevron-down'} />
    </Button>
  );
}

export function VersionRow({
  version: v,
  context,
  inRun = false,
}: {
  readonly version: BoardVersionInfo;
  readonly context: RowContext;
  /** In a row of saves that is open: who made them stands above. */
  readonly inRun?: boolean;
}) {
  const id = useId();
  const { lead, rest, kind } = saying(v, context);
  const left = rest.length + (v.changes?.more ?? 0);
  const isLong = v.message !== undefined && (v.message.length > NOTE_LONG || /\n/.test(v.message));
  const isOpen = (left > 0 || isLong) && context.isWhole(v);
  const toggle = (): void => {
    context.toggleWhole(v);
  };
  const [only] = rest;
  const isLive = v.version === context.live;
  const note = (
    <>
      <span className={cx(styles['noteIcon'])} aria-hidden="true" />
      <span className={cx(styles['text'])}>{v.message}</span>
    </>
  );
  return (
    <li
      className={cx(styles['item'])}
      data-kind={kind}
      data-version={v.version}
      data-live={isLive ? '' : undefined}
      data-in-run={inRun ? '' : undefined}
    >
      <div className={cx(styles['row'])}>
        {/* Room for the tick of the versions to compare. */}
        <span />
        <Mark kind={kind} />
        <span className={cx(styles['number'])}>
          <span className={cx(styles['srOnly'])}>{tbh('version', { n: v.version })}</span>
          <span aria-hidden="true">{v.version}</span>
        </span>
        <div className={cx(styles['what'])}>
          {lead}
          {kind !== 'save' && left === 1 && only !== undefined ? (
            <span className={cx(styles['aside'])}>
              <Fact s={only} />
            </span>
          ) : (
            left > 0 && (
              <More
                label={
                  isOpen ? tbh('less') : tbh(kind === 'save' ? 'more' : 'changes', { n: left })
                }
                isOpen={isOpen}
                controls={id}
                onPress={toggle}
              />
            )
          )}
          {v.message !== undefined &&
            (isLong ? (
              <Button
                variant="ghost"
                className={cx(styles['note'])}
                aria-expanded={isOpen}
                onPress={toggle}
              >
                {note}
              </Button>
            ) : (
              <span className={cx(styles['note'])} title={tbh('note', { text: v.message })}>
                {note}
              </span>
            ))}
          {isLive && <span className={cx(styles['liveTag'])}>{tbh('live')}</span>}
        </div>
        <Who author={v.author} context={context} />
        <At to={v.createdAt} context={context} />
        {context.onRestore !== null && !isLive && (
          <span className={cx(styles['acts'])}>
            <Tooltip label={tbh('restore')} placement="bottom end">
              <IconButton
                icon="history"
                aria-label={tbh('restore.it', { n: v.version })}
                onPress={() => context.onRestore?.(v)}
              />
            </Tooltip>
          </span>
        )}
      </div>
      {isOpen && (
        <div id={id} className={cx(styles['facts'])}>
          {isLong && <p className={cx(styles['wholeNote'])}>{v.message}</p>}
          {!(kind !== 'save' && left === 1) && (
            <ul className={cx(styles['list'])}>
              {rest.map((s, i) => (
                <li key={i}>
                  <Fact s={s} />
                </li>
              ))}
              {(v.changes?.more ?? 0) > 0 && (
                <li className={cx(styles['rest'])}>{tbh('more', { n: v.changes?.more ?? 0 })}</li>
              )}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

/** The version before couldn't be read: nothing is known of what was changed. */
const isUnknown = ({ items }: ChangeList): boolean =>
  items.some((c) => c.what === 'other' && c.name === 'unreadable');

export function SavesRow({
  saves,
  context,
}: {
  readonly saves: readonly BoardVersionInfo[];
  readonly context: RowContext;
}) {
  const id = useId();
  const [newest] = saves;
  const oldest = saves.at(-1);
  if (newest === undefined || oldest === undefined) return null;
  const n = saves.length;
  const isOpen = context.isOpen(saves);
  const toggle = (): void => {
    context.toggle(saves);
  };
  // What a save leaves out is like a save of its own that nothing is known of.
  const facts = [...saves]
    .reverse()
    .flatMap(({ changes: c }) =>
      c === undefined || isUnknown(c) ? [null] : c.more > 0 ? [c.items, null] : [c.items],
    );
  const all = sentences(together(facts), context);
  const [first] = all;
  const left = all.length - 1;
  // That it is as it was is only known if every save tells all that it changed.
  const isBack = !facts.includes(null) && facts.some((f) => f !== null && f.length > 0);
  const dark = saves.filter(({ changes: c }) => c === undefined || isUnknown(c)).length;
  const which = saves.some((v) => (v.changes?.more ?? 0) > 0)
    ? tbh('fold.some', { saves: n })
    : left > 0
      ? tbh('fold.more', { n: left, saves: n })
      : tbh('fold.in', { n });
  return (
    <li
      className={cx(styles['item'])}
      data-kind="save"
      data-saves={n}
      data-open={isOpen ? '' : undefined}
    >
      <div className={cx(styles['row'])}>
        <Button
          variant="ghost"
          className={cx(styles['fold'])}
          aria-label={tbh(isOpen ? 'fold.hide' : 'fold.show', { n })}
          aria-expanded={isOpen}
          {...(isOpen ? { 'aria-controls': id } : {})}
          onPress={toggle}
        >
          <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} />
        </Button>
        <Mark kind="save" count={n} />
        <span className={cx(styles['number'])}>
          <span className={cx(styles['srOnly'])}>
            {tbh('versions', { which: tbh('span', { a: oldest.version, b: newest.version }) })}
          </span>
          <span aria-hidden="true">{`${String(oldest.version)}–${String(newest.version)}`}</span>
        </span>
        <div className={cx(styles['what'])}>
          {first === undefined ? (
            <span className={cx(styles['fact'], styles['main'], styles['plain'])}>
              <span className={cx(styles['text'])}>{tbh(isBack ? 'fold.nothing' : 'unknown')}</span>
            </span>
          ) : (
            <Fact s={first} main />
          )}
          <More
            label={dark > 0 && dark < n ? tbh('fold.dark', { which, n: dark }) : which}
            isOpen={isOpen}
            controls={id}
            onPress={toggle}
            isSecond
          />
        </div>
        <Who author={newest.author} context={context} />
        <At from={oldest.createdAt} to={newest.createdAt} context={context} />
      </div>
      {isOpen && (
        <ol id={id} className={cx(styles['rows'])}>
          {saves.map((v) => (
            <VersionRow key={v.version} version={v} context={context} inRun />
          ))}
        </ol>
      )}
    </li>
  );
}

type Area = BoardHistoryEvent['fromArea'];

function Place({ area, titles }: { area: Area; titles: readonly string[] | undefined }) {
  const isFolder = area !== 'personal' && titles !== undefined && titles.length > 0;
  return (
    <span className={cx(styles['place'])}>
      {isFolder ? <FolderGlyph /> : <AreaGlyph personal={area === 'personal'} />}
      {isFolder ? titles.join(' / ') : tbh(area === 'personal' ? 'areaPersonal' : 'areaShared')}
    </span>
  );
}

/** What happened, by what is known of it: inside Personal no folder is told. */
function eventText(e: BoardHistoryEvent): keyof typeof boardHistoryMessages {
  const { kind, fromArea, toArea } = e;
  if (kind === 'delete') return fromArea === undefined ? 'deleted.some' : 'deletedFrom';
  if (kind === 'undelete') return toArea === undefined ? 'returned.some' : 'returned';
  if (fromArea === undefined || toArea === undefined) return 'moved.some';
  return fromArea === 'personal' && toArea === 'personal' ? 'moved.personal' : 'moved';
}

export function EventRow({
  event: e,
  context,
}: {
  readonly event: BoardHistoryEvent;
  readonly context: RowContext;
}) {
  const parts = {
    from: <Place area={e.fromArea} titles={e.from} />,
    to: <Place area={e.toArea} titles={e.to} />,
  };
  return (
    <li className={cx(styles['item'])} data-kind={e.kind} data-event="">
      <div className={cx(styles['row'])}>
        <span />
        <Mark kind={e.kind} />
        <span />
        <div className={cx(styles['what'])}>
          <span className={cx(styles['fact'], styles['main'], styles['plain'])}>
            <span className={cx(styles['text'])}>
              <Filled id={eventText(e)} parts={parts} />
            </span>
          </span>
        </div>
        <Who author={e.author} context={context} />
        <At to={e.at} context={context} />
      </div>
    </li>
  );
}
