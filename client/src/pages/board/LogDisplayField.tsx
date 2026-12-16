/**
 * The panel editor's log display for a Logs panel (#298): Order (Newest first or Oldest first),
 * Wrap lines, Show level, Show minimap and Prettify JSON (#370, T26-010), Dedupe (#372, T26-025),
 * Show and Baseline (#376, T26-051) and Row labels (label names separated by commas). Each writes
 * `vis.options` with only what differs from the defaults (`logDisplay`), so a panel without
 * changes keeps no options. The panel starts from these on every load; the panel toolbar's order,
 * wrap and Display menu stay the viewer's, for the session.
 */
import { useId, useState, type JSX } from 'react';
import type { DataPanelSpec, VisOptions } from '../../api/types';
import { logDisplay } from '../../boards/logDisplay';
import { t, type MessageId } from '../../i18n/t';
import { DEDUPE_MODES, type DedupeMode } from '../../logs/dedupe';
import { PATTERN_BASELINE_LABEL, PATTERN_BASELINES } from '../../logs/patternMode';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import styles from './Board.module.css';

type Vis = DataPanelSpec['vis'];

/** The placeholder: example label names (not text to translate). */
const EXAMPLE = 'app, pod';
type LogKey =
  | 'wrap'
  | 'order'
  | 'rowLabels'
  | 'level'
  | 'minimap'
  | 'prettify'
  | 'dedupe'
  | 'mode'
  | 'patternBaseline';

const DEDUPE_LABEL: Readonly<Record<DedupeMode, MessageId>> = {
  off: 'logs.dedupe.off',
  exact: 'logs.dedupe.exact',
  numbers: 'logs.dedupe.numbers',
  signature: 'logs.dedupe.signature',
};

/** `vis` with option `key` set to `v`, or removed when `v` is undefined (then `options` if empty). */
function withOption<K extends LogKey>(vis: Vis, key: K, v: VisOptions[K] | undefined): Vis {
  const { options, ...rest } = vis;
  const kept = Object.entries(options ?? {}).filter(([k]) => k !== key);
  const next: VisOptions = Object.fromEntries(v === undefined ? kept : [...kept, [key, v]]);
  return Object.keys(next).length === 0 ? rest : { ...rest, options: next };
}

/** The names of `text`: trimmed, split at commas, empty parts dropped. */
function namesOf(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

export function LogDisplayField({
  vis,
  errorAt,
  readOnly,
  onVis,
}: {
  readonly vis: Vis;
  /** The error under `…/vis/options/<key>`, or null. */
  readonly errorAt: (key: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: Vis) => void;
}): JSX.Element {
  const hintId = useId();
  const d = logDisplay(vis.options);
  const joined = d.rowLabels.join(', ');
  const [text, setText] = useState(joined);
  const [seen, setSeen] = useState(joined);
  // A change from outside (another field, undo) re-seeds the text unless it already reads so.
  if (seen !== joined) {
    setSeen(joined);
    if (namesOf(text).join(', ') !== joined) setText(joined);
  }
  const error =
    errorAt('order') ??
    errorAt('wrap') ??
    errorAt('level') ??
    errorAt('minimap') ??
    errorAt('prettify') ??
    errorAt('mode');
  return (
    <fieldset className={cx(styles['options'])} data-log-display="">
      <legend className={cx(styles['optionsLegend'])}>{t('editor.logs.display')}</legend>
      <SegmentedControl
        label={t('logs.order')}
        options={[
          { id: 'backward', label: t('logs.order.backward') },
          { id: 'forward', label: t('logs.order.forward') },
        ]}
        value={d.direction}
        onChange={(dir) => {
          onVis(withOption(vis, 'order', dir === 'forward' ? 'oldest' : undefined));
        }}
        isDisabled={readOnly}
      />
      <div className={cx(styles['logDisplayChecks'])}>
        <Checkbox
          isSelected={d.wrap}
          isDisabled={readOnly}
          onChange={(on) => {
            onVis(withOption(vis, 'wrap', on ? true : undefined));
          }}
        >
          {t('logs.wrap')}
        </Checkbox>
        <Checkbox
          isSelected={d.level === 'tag'}
          isDisabled={readOnly}
          onChange={(on) => {
            onVis(withOption(vis, 'level', on ? undefined : 'none'));
          }}
        >
          {t('editor.logs.level')}
        </Checkbox>
        <Checkbox
          isSelected={d.minimap}
          isDisabled={readOnly}
          onChange={(on) => {
            onVis(withOption(vis, 'minimap', on ? undefined : false));
          }}
        >
          {t('editor.logs.minimap')}
        </Checkbox>
        <Checkbox
          isSelected={d.prettify}
          isDisabled={readOnly}
          onChange={(on) => {
            onVis(withOption(vis, 'prettify', on ? true : undefined));
          }}
        >
          {t('editor.logs.prettify')}
        </Checkbox>
      </div>
      <Select
        label={t('editor.logs.dedupe')}
        value={d.dedupe}
        options={DEDUPE_MODES.map((id) => ({ id, label: t(DEDUPE_LABEL[id]) }))}
        onChange={(m) => {
          onVis(withOption(vis, 'dedupe', m === 'off' ? undefined : m));
        }}
        error={errorAt('dedupe')}
        isDisabled={readOnly}
      />
      <SegmentedControl
        label={t('editor.logs.show')}
        options={[
          { id: 'lines', label: t('logs.show.lines') },
          { id: 'patterns', label: t('logs.show.patterns') },
        ]}
        value={d.mode}
        onChange={(m) => {
          onVis(withOption(vis, 'mode', m === 'lines' ? undefined : m));
        }}
        isDisabled={readOnly}
      />
      <Select
        label={t('editor.logs.baseline')}
        value={d.patternBaseline}
        options={PATTERN_BASELINES.map((id) => ({ id, label: t(PATTERN_BASELINE_LABEL[id]) }))}
        onChange={(b) => {
          onVis(withOption(vis, 'patternBaseline', b === '7d' ? undefined : b));
        }}
        error={errorAt('patternBaseline')}
        isDisabled={readOnly}
      />
      <div className={cx(styles['editorWide'], styles['unitField'])}>
        <TextField
          label={t('editor.logs.rowLabels')}
          placeholder={EXAMPLE}
          value={text}
          mono
          isReadOnly={readOnly}
          autoComplete="off"
          spellCheck="false"
          aria-describedby={hintId}
          error={errorAt('rowLabels')}
          onChange={(s) => {
            setText(s);
            const names = namesOf(s);
            setSeen(names.join(', '));
            onVis(withOption(vis, 'rowLabels', names.length === 0 ? undefined : names));
          }}
        />
        <p id={hintId} className={cx(styles['unitHint'])}>
          {t('editor.logs.rowLabels.hint')}
        </p>
      </div>
      {error !== null && <p className={cx(styles['optionsError'])}>{error}</p>}
    </fieldset>
  );
}
