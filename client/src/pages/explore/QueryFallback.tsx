/**
 * The plain text area a query field shows when the editor chunk fails to load (#147, #67; T09-004,
 * T08 §4.8): Shift+Enter, Ctrl+Enter or Meta+Enter run it, unchanged text included. It keeps its
 * own text; a changed `value` replaces it, as the editor host does, and so do `change` and `reset` of its handle. A degraded fallback, not an
 * editor surface: no completion, highlighting or diagnostics.
 */
import { useImperativeHandle, useRef, useState, type JSX, type Ref } from 'react';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import type { TextChange } from '../../editor/view';
import { TextArea } from '../../kit/TextArea';

export interface QueryFallbackProps {
  /** Seeds the text; a new value (by `!==`) replaces it. */
  readonly value: string;
  readonly label: string;
  /** Default false. */
  readonly readOnly?: boolean;
  readonly onChange: (text: string) => void;
  /** No argument, as the editor's `onRun`. */
  readonly onRun: () => void;
  /** As the editor's. */
  readonly ref?: Ref<QueryEditorHandle>;
}

/** The text after a change. */
const spliced = ({ before, splices }: TextChange): string =>
  splices
    .toSorted((a, b) => b.from - a.from)
    .reduce((t, s) => t.slice(0, s.from) + s.insert + t.slice(s.to), before);

export function QueryFallback({ ref, ...p }: QueryFallbackProps): JSX.Element {
  const area = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(p.value);
  const [seed, setSeed] = useState(p.value);
  /** The text run last: when `value` becomes that, what was typed since stays (as in the editor). */
  const [ran, setRan] = useState<string | null>(null);
  // Adjusted while rendering: a new `value` replaces the text.
  if (p.value !== seed) {
    setSeed(p.value);
    if (p.value !== ran) setText(p.value);
    setRan(null);
  }
  const { onChange } = p;
  useImperativeHandle(ref, () => {
    const reset = (t: string): void => {
      setText(t);
      setRan(t);
    };
    return {
      focus: () => {
        area.current?.focus();
      },
      insert: (t) => {
        const text = (area.current?.value ?? '') + t;
        setText(text);
        onChange(text);
      },
      change: (c) => {
        if (area.current?.value === c.before) reset(spliced(c));
      },
      reset,
    };
  }, [onChange]);
  return (
    <TextArea
      inputRef={area}
      label={p.label}
      value={text}
      onChange={(v) => {
        setText(v);
        p.onChange(v);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          setRan(text);
          p.onRun();
        } else {
          e.continuePropagation();
        }
      }}
      isReadOnly={p.readOnly ?? false}
      mono
      rows={5}
      spellCheck="false"
      autoComplete="off"
    />
  );
}
