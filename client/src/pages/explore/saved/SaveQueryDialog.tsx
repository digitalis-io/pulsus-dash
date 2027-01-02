/**
 * "Save query" (SRF-083): a name, and who sees it. When a saved query is open it is changed, or another one is made of it. It closes
 * when the query is saved; until then it stays, with what is wrong and what was typed.
 */
import { useRef, useState, type JSX } from 'react';
import {
  Label,
  RadioButton,
  RadioField,
  RadioGroup,
  type RadioGroupProps,
} from 'react-aria-components';
import type { SavedQuery, SavedQueryArea, SavedQuerySpec } from '../../../api/savedQueries';
import { useApi } from '../../../app/providers';
import { NewQuery } from '../../../explore/saved/newQuery';
import type { Changes } from '../../../explore/saved/saving';
import { tsq } from '../../../i18n/messages.savedQueries';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import { TextField } from '../../../kit/TextField';
import { useBoardTree } from '../../../shell/SidebarBoards';
import { NotPrivate } from './NotPrivate';
import { refusalOf, type Refusal } from './refusal';
import styles from './saved.module.css';
import { useMayShare } from './useSavedQueries';

/** Whom a new one is for, unless told otherwise. */
const FIRST_AREA: SavedQueryArea = 'personal';

export interface SaveQueryDialogProps {
  readonly tenant: string;
  readonly what: {
    readonly spec: SavedQuerySpec;
    /** The name that is offered. */
    readonly name: string;
    /** What isn't saved, in a sentence; null: nothing that one would miss. */
    readonly leftOut: string | null;
    /** The one that is open, with the state that a change must be sent with; null: nobody knows it. */
    readonly open: (Omit<SavedQuery, 'etag'> & { readonly etag: string | null }) | null;
    /** A new one is wanted. */
    readonly isNew: boolean;
  };
  readonly changes: Changes;
  readonly onClose: () => void;
  /** `sent`: the state that it was changed from; null: it is a new one. */
  readonly onSaved: (q: SavedQuery, sent: string | null) => void;
}

function Choice({
  label,
  options,
  ...p
}: Omit<RadioGroupProps, 'children' | 'className'> & {
  readonly label: string;
  readonly options: readonly (readonly [value: string, text: string])[];
}): JSX.Element {
  return (
    <RadioGroup {...p} className={cx(styles['choice'])}>
      <Label className={cx(styles['label'])}>{label}</Label>
      {options.map(([value, text]) => (
        <RadioField key={value} value={value} className={cx(styles['option'])}>
          <RadioButton className={cx(styles['radio'])}>
            <span className={cx(styles['dot'])} aria-hidden="true" />
            <span className={cx(styles['optionText'])}>{text}</span>
          </RadioButton>
        </RadioField>
      ))}
    </RadioGroup>
  );
}

/** "2 queries, one of them hidden · Bars", "Rows by resource.service.name": what goes along beside the one query that anybody sees; null: nothing. */
function aboutOf({ queries, chart, traces }: SavedQuerySpec): string | null {
  const n = queries.length;
  const hidden = queries.filter((q) => q.hidden === true).length;
  const several = [
    ...(n === 1 ? [] : [tsq('queries.many', { n })]),
    ...(hidden === 0 || n === 1
      ? []
      : [hidden === 1 ? tsq('hidden.one') : tsq('hidden.many', { n: hidden })]),
  ].join(', ');
  const kind = chart?.vis === undefined ? '' : t(`editor.vis.${chart.vis}`);
  const by = traces?.by === undefined ? '' : tsq('rows.by', { by: traces.by });
  return [several, kind, by].filter(Boolean).join(' · ') || null;
}

export function SaveQueryDialog(p: SaveQueryDialogProps): JSX.Element {
  const { spec, name, leftOut, open, isNew: wantsNew } = p.what;
  const api = useApi();
  const mayShare = useMayShare();
  const isPrivate = useBoardTree(p.tenant).data?.private;
  const mayChange = open !== null && (open.area === 'personal' || mayShare);
  const [isNew, setNew] = useState(wantsNew || !mayChange);
  const [title, setTitle] = useState(open?.title ?? name);
  const [area, setArea] = useState<SavedQueryArea>(
    mayShare ? (open?.area ?? FIRST_AREA) : 'personal',
  );
  const [wrong, setWrong] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const isBusy = useRef(false);
  const [made] = useState(() => new NewQuery());
  const changed = isNew ? null : open;

  const send = async (): Promise<void> => {
    if (isBusy.current) return;
    const asked = { title: title.trim(), area, spec };
    if (asked.title === '') {
      setWrong({ atName: true, text: tsq('no.title.required') });
      return;
    }
    if (changed !== null && changed.etag === null) {
      setWrong({ atName: false, text: tsq('stale') });
      return;
    }
    isBusy.current = true;
    setBusy(true);
    setWrong(null);
    try {
      const saved = await api.savedQueries();
      const q =
        changed === null
          ? await made.save(saved, asked)
          : (await p.changes.change(saved, changed.uid, changed.etag ?? '', asked)).q;
      p.onSaved(q, changed?.etag ?? null);
    } catch (e) {
      setWrong(refusalOf(e, p.changes));
    } finally {
      isBusy.current = false;
      setBusy(false);
    }
  };
  const about = aboutOf(spec);
  const onlyMe = tsq(isPrivate === true ? 'onlyYou' : 'personal');

  return (
    <ModalDialog
      title={tsq('save.title')}
      isOpen
      // What comes of a save must not be missed.
      onCloseRequest={() => !isBusy.current}
      onOpenChange={(isOpen) => {
        if (!isOpen) p.onClose();
      }}
    >
      <form
        className={cx(styles['form'])}
        aria-busy={busy}
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {open !== null && mayChange && (
          <Choice
            label={tsq('save.what')}
            value={isNew ? 'new' : 'change'}
            options={[
              ['change', tsq('save.change', { title: open.title })],
              ['new', tsq('save.new')],
            ]}
            onChange={(v) => {
              setNew(v === 'new');
              setWrong(null);
            }}
          />
        )}
        <TextField
          label={tsq('save.name')}
          value={title}
          onChange={(v) => {
            setTitle(v);
            setWrong(null);
          }}
          error={wrong?.atName === true ? wrong.text : null}
          autoComplete="off"
          autoFocus
          onFocus={(e) => {
            // As it opens: the first key takes the place of what is offered.
            if (e.target instanceof HTMLInputElement && title === (open?.title ?? name))
              e.target.select();
          }}
        />
        {mayShare ? (
          <Choice
            label={tsq('save.who')}
            value={area}
            options={[
              ['personal', onlyMe],
              ['shared', tsq('everybody')],
            ]}
            onChange={(v) => {
              setArea(v === 'shared' ? 'shared' : 'personal');
              setWrong(null);
            }}
          />
        ) : (
          <div className={cx(styles['choice'])}>
            <span className={cx(styles['label'])}>{tsq('save.who')}</span>
            <span className={cx(styles['optionText'])}>{onlyMe}</span>
          </div>
        )}
        {changed !== null && changed.area !== area && (
          <p role="status" className={cx(styles['note'])}>
            {tsq(area === 'shared' ? 'save.shares' : 'save.takes')}
          </p>
        )}
        {area === 'personal' && isPrivate !== undefined && <NotPrivate isPrivate={isPrivate} />}
        {about !== null && <p className={cx(styles['note'])}>{about}</p>}
        {leftOut !== null && <p className={cx(styles['note'])}>{leftOut}</p>}
        {wrong !== null && !wrong.atName && (
          <p role="alert" className={cx(styles['wrong'])}>
            {wrong.text}
          </p>
        )}
        <div className={cx(styles['actions'])}>
          <Button slot="close" isDisabled={busy}>
            {tsq('cancel')}
          </Button>
          <Button variant="primary" type="submit" isDisabled={busy}>
            {tsq('save.go')}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}
