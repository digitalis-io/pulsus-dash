/** One dashboard of the import dialog (#888 part B): its title, what to do with it, and what becomes of it. */
import { type JSX, type ReactNode, type Ref } from 'react';
import { Link, type To } from 'react-router';
import { CONVERTER } from '../../import/report';
import type { Job } from '../../import/jobs';
import { replaceable, type Known } from '../../import/run';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { TextField } from '../../kit/TextField';
import { ImportReport } from './ImportReport';
import type { ImportRun, RowView } from './importRun';
import styles from './ImportDialog.module.css';
import { failureText, ti } from './text';
import { TONE } from './VerdictMark';

export function ImportDetail({
  ref,
  row: r,
  run,
  busy,
  href,
  onBack,
}: {
  ref: Ref<HTMLElement>;
  row: RowView;
  run: ImportRun;
  busy: boolean;
  href: (uid: string) => To;
  onBack: () => void;
}): JSX.Element {
  const job = r.job === null || typeof r.job === 'string' ? null : r.job;
  const title = job === null ? r.file : r.title.trim() || job.spec.title;
  /** A replaced board keeps its title. */
  const named = r.importable && r.mode !== 'replace';
  return (
    <section
      ref={ref}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it scrolls
      tabIndex={0}
      aria-label={ti('detail', { title })}
      className={cx(styles['detail'])}
    >
      <div className={cx(styles['back'])}>
        <Button variant="ghost" onPress={onBack}>
          {ti('back')}
        </Button>
      </div>
      <div className={cx(styles['head'])}>
        {job !== null && named ? (
          <TextField
            label={ti('name')}
            value={r.title}
            maxLength={200}
            isDisabled={busy}
            placeholder={job.spec.title}
            autoComplete="off"
            onChange={(v) => {
              run.rename(r.id, v);
            }}
          />
        ) : (
          <h3 className={cx(styles['name'])}>{title}</h3>
        )}
      </div>
      <div className={cx(styles['originRow'])}>
        <p className={cx(styles['origin'])}>
          {job !== null && ti('from', { file: r.file })}
          {job !== null && job.folder.length > 0 && (
            <span className={cx(styles['path'])}>{job.folder.join(' / ')}</span>
          )}
        </p>
        <Button
          variant="ghost"
          className={cx(styles['remove'])}
          isDisabled={busy}
          onPress={() => {
            run.remove(r.id);
          }}
        >
          <Icon name="trash-2" />
          {ti('remove')}
        </Button>
      </div>
      {typeof r.job === 'string' && <Note tone="bad">{ti(r.job)}.</Note>}
      {r.twin !== null && <Note>{ti('twin', { file: r.twin })}.</Note>}
      <Became row={r} href={href} />
      {job !== null && r.importable && r.known.length > 0 && (
        <Before row={r} job={job} run={run} busy={busy} href={href} />
      )}
      {r.unasked.length > 0 && r.importable && (
        <Note>{ti('unasked', { names: r.unasked.join(', ') })}</Note>
      )}
      {job !== null && <ImportReport report={job.report} spec={job.spec} />}
    </section>
  );
}

function Note({
  tone = 'plain',
  children,
}: {
  tone?: 'plain' | 'good' | 'bad';
  children: ReactNode;
}): JSX.Element {
  return (
    <div
      className={cx(
        styles['note'],
        tone === 'plain' ? undefined : TONE[tone === 'good' ? 'exact' : 'missing'],
      )}
      data-tone={tone}
    >
      <Icon name={tone === 'good' ? 'check' : 'info'} />
      <div>{children}</div>
    </div>
  );
}

function OpenLink({ to, title }: { to: To; title: string }): JSX.Element {
  return (
    <Link to={to} target="_blank" rel="noopener" className={cx(styles['open'])}>
      {ti('open', { title })}
      <Icon name="arrow-up-right" />
    </Link>
  );
}

/** What the import made of it. */
function Became({
  row: { outcome: o, job },
  href,
}: {
  row: RowView;
  href: (uid: string) => To;
}): JSX.Element | null {
  if (o === null || job === null || typeof job === 'string') return null;
  const { title, uid } = o;
  const open = uid !== undefined && <OpenLink to={href(uid)} title={title} />;
  switch (o.result) {
    case 'created':
      return (
        <Note tone="good">
          {ti('madeAs', { title })} {open}
        </Note>
      );
    case 'replaced':
      return (
        <Note tone="good">
          {ti('replacedAs', { title })} {open}
        </Note>
      );
    case 'unchanged':
      return (
        <Note>
          {ti('sameAs', { title })} {open}
        </Note>
      );
    case 'failed':
      return <Note tone="bad">{failureText(o.error, job)}</Note>;
    default:
      return (
        <Note>
          {o.code === 'several' ? ti('leftSeveral') : ti('leftChanged', { title })} {open}
        </Note>
      );
  }
}

/** What differs from the time it was imported. */
function since(k: Known, job: Job): string {
  if (k.hash !== job.hash) return ti('newFile');
  return ti(k.converter === CONVERTER ? 'sameFile' : 'newConverter');
}

type Choice = 'skip' | 'replace' | 'again';

/** It was imported before: skip it, bring the board up to date, or make another. */
function Before({
  row: r,
  job,
  run,
  busy,
  href,
}: {
  row: RowView;
  job: Job;
  run: ImportRun;
  busy: boolean;
  href: (uid: string) => To;
}): JSX.Element | null {
  const target = replaceable(r.known);
  const first = typeof target === 'string' ? r.known[0] : target;
  if (first === undefined) return null;
  const choice: Choice = r.ticked ? (r.choice ?? 'skip') : 'skip';
  const never =
    target === 'changed' ? ti('neverChanged') : target === 'several' ? ti('neverSeveral') : '';
  const how = choice === 'replace' ? ti('replaceHow') : choice === 'again' ? ti('againHow') : '';
  return (
    <div className={cx(styles['before'])} data-known="">
      <p>
        {r.known.length === 1
          ? ti('knownAs', { title: first.title })
          : ti('knownMany', { n: r.known.length })}{' '}
        {since(first, job)} <OpenLink to={href(first.uid)} title={first.title} />
      </p>
      <SegmentedControl<Choice>
        label={ti('what')}
        value={choice}
        isDisabled={busy}
        options={[
          { id: 'skip', label: ti('skip') },
          { id: 'replace', label: ti('replace'), isDisabled: typeof target === 'string' },
          { id: 'again', label: ti('again') },
        ]}
        onChange={(v) => {
          run.choose(r.id, v === 'skip' ? null : v);
        }}
      />
      {never !== '' && <p className={cx(styles['quiet'])}>{never}</p>}
      {how !== '' && <p className={cx(styles['quiet'])}>{how}</p>}
    </div>
  );
}
