/** The parts of a row of a history (SRF-023, ENT-018): who, when, one thing that changed, and the button that shows more. */
import type { components } from '../../../api/gen/schema';
import { formatDate, formatHourMinute, formatTime } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { initials } from '../../../shell/UserMenu';
import type { Sentence } from './changeText';
import { Tile } from './Mark';
import styles from './Rows.module.css';
import { tbh } from './text';

type Author = Readonly<components['schemas']['Author']>;

const HUES = 6;
/** A person has one of the hues, everywhere the same. */
function hueOf({ id, name }: Author): string {
  let h = 0;
  for (const c of id ?? name) h = (h * 31 + (c.codePointAt(0) ?? 0)) >>> 0;
  return String((h % HUES) + 1);
}

export function Who({
  author,
  context,
}: {
  readonly author: Author;
  /** The id of who looks. */
  readonly context: { readonly self: string };
}) {
  const isMine = author.id !== undefined && author.id === context.self;
  return (
    <span className={cx(styles['who'])} title={author.name}>
      <span className={cx(styles['person'])} data-hue={hueOf(author)} aria-hidden="true">
        {author.kind === 'service_account' ? (
          <Icon name="key" />
        ) : author.kind === 'system' ? (
          <Icon name="server" />
        ) : author.kind === 'nobody' ? (
          <Icon name="lock" />
        ) : (
          initials(author.name)
        )}
      </span>
      <span className={cx(styles['name'])}>{isMine ? tbh('you') : author.name}</span>
    </span>
  );
}

export function At({
  from,
  to,
  context,
}: {
  from?: string;
  to: string;
  context: { readonly timeZone: string };
}) {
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

/** "and 3 more", or what a restore and an import changed: a button that shows them. */
export function More({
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

/** Under the last row, while there are older ones. */
export function Older(p: {
  readonly isLoading: boolean;
  /** What to say of a read that failed; '': it didn't. */
  readonly failed: string;
  readonly onPress: () => void;
}) {
  return (
    <div className={cx(styles['older'])}>
      <Button isPending={p.isLoading} onPress={p.onPress}>
        {tbh(p.isLoading ? 'older.loading' : p.failed !== '' ? 'again' : 'older')}
      </Button>
      <span role="status">{p.failed}</span>
    </div>
  );
}
