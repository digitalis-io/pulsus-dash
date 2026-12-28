/**
 * The description of a panel, in the panel and the widget editor (board spec v40, VIZ-152): Markdown, at most 2,000
 * characters. Empty: the panel has none.
 */
import { useId, type JSX } from 'react';
import { MAX_DESCRIPTION } from '../../boards/spec';
import { tp } from '../../boards/t';
import { cx } from '../../kit/cx';
import { TextArea } from '../../kit/TextArea';
import styles from './Board.module.css';

/** The count shows from here on. */
const NEAR = 1800;

/** What was typed or pasted, as a board can hold it: line feeds alone, and no other control but the tab. */
export function descriptionOf(text: string): string | undefined {
  const kept = text
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex -- the controls that a board refuses
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
  return kept === '' ? undefined : kept;
}

export function DescriptionField(p: {
  readonly value: string | undefined;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onChange: (description: string | undefined) => void;
}): JSX.Element {
  const id = useId();
  const n = Array.from(p.value ?? '').length;
  return (
    <div className={cx(styles['titleField'], styles['descriptionField'])}>
      <TextArea
        label={tp('editor.description')}
        value={p.value ?? ''}
        onChange={(text) => {
          p.onChange(descriptionOf(text));
        }}
        error={p.error}
        isReadOnly={p.readOnly}
        rows={2}
        grows
        aria-describedby={id}
      />
      <p id={id} className={cx(styles['unitHint'], styles['descriptionHint'])}>
        <span>{tp('editor.description.hint')}</span>
        {n >= NEAR && (
          <span data-description-count="" data-over={n > MAX_DESCRIPTION ? '' : undefined}>
            {tp('editor.description.count', {
              n: n.toLocaleString('en-GB'),
              max: MAX_DESCRIPTION.toLocaleString('en-GB'),
            })}
          </span>
        )}
      </p>
    </div>
  );
}
