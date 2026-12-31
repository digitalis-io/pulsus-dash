/**
 * What the fields of an opened log line can do (SRF-037): on the log page they filter, on a board nothing. The line's tree
 * and the Inspector read it. The page brings the buttons and the rules along, so a board loads neither.
 */
import { createContext, useContext, type ComponentType } from 'react';
import type { FieldRef } from '../editor/lang/logql/edit';
import type { Structured } from './structured';

export interface FieldActionsProps {
  readonly field: string;
  readonly value: string;
  readonly onPick: (not: boolean) => void;
  /** Reached by the keys of what is around them, not by Tab. */
  readonly keys?: boolean;
}

export interface LineActions {
  /** Filters by the value, or with `not` leaves it out. */
  readonly filter: (field: FieldRef, value: string, not: boolean) => void;
  /** The labels of a series of a chart filter too. */
  readonly ofSeries?: boolean;
  /** Only and Not. */
  readonly Buttons: ComponentType<FieldActionsProps>;
  /**
   * What the value at a JSON Pointer of a line is for a query; null for what is no field. `outer` are the names of the
   * line's labels and metadata.
   */
  readonly fieldAt: (
    line: Structured,
    pointer: string,
    outer: ReadonlySet<string>,
  ) => { readonly ref: FieldRef; readonly value: string } | null;
}

export const LineActionsContext = createContext<LineActions | null>(null);

export const useLineActions = (): LineActions | null => useContext(LineActionsContext);
