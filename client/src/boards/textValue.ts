/** Stub: what a typed text is sent as (#888 D5). */
import type { VarValue } from '../api/types';

export type PatternProblem = 'unclosed' | 'unopened' | 'escape' | 'repeat' | 'unsupported';
export const cleanText = (s: string): string => s;
export const patternProblem = (_s: string): PatternProblem | null => null;
export const textValue = (text: string, _pattern: boolean): VarValue | null => text;
export const readPattern = (_sent: string): string | null => null;
