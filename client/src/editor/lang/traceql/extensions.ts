/**
 * The TraceQL editor extensions (T09-003): highlighting by a CodeMirror `StreamLanguage` over `scanAt`, resumable per line
 * for a raw string that spans lines. There is no completion: every task has a control (SRF-084).
 */
import { StreamLanguage, syntaxHighlighting, type StringStream } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { tags, type Tag } from '@lezer/highlight';
import { promqlHighlight } from '../../theme';
import { FUNCTIONS, KEYWORDS } from './grammar';
import { scanAt, type TraceToken } from './lexer';

const TOKEN_TABLE: Readonly<Record<string, Tag>> = {
  labelName: tags.labelName,
  function: tags.function(tags.variableName),
  keyword: tags.keyword,
  variableName: tags.variableName,
  string: tags.string,
  number: tags.number,
  operator: tags.operator,
  brace: tags.brace,
  paren: tags.paren,
  invalid: tags.invalid,
};

interface LexState {
  inRaw: boolean;
}

function styleOf(t: TraceToken, word: string): string | null {
  switch (t.kind) {
    case 'ident':
      if (FUNCTIONS.has(word)) return 'function';
      if (KEYWORDS.has(word)) return 'keyword';
      return 'labelName';
    case 'variable':
      return 'variableName';
    case 'string':
      return 'string';
    case 'number':
    case 'duration':
      return 'number';
    case 'op':
    case 'comma':
      return 'operator';
    case 'lbrace':
    case 'rbrace':
      return 'brace';
    case 'lparen':
    case 'rparen':
      return 'paren';
    case 'error':
      return 'invalid';
    case 'space':
      return null;
  }
}

export const traceqlLanguage: StreamLanguage<LexState> = StreamLanguage.define<LexState>({
  name: 'traceql',
  startState: () => ({ inRaw: false }),
  copyState: (st) => ({ ...st }),
  token(stream: StringStream, st: LexState): string | null {
    const raw = st.inRaw;
    const t = scanAt(stream.string, stream.pos, raw);
    stream.pos = t.to;
    if (t.kind === 'string') {
      const opensRaw = raw || stream.string[t.from] === '`';
      st.inRaw = opensRaw && !t.closed;
    }
    return styleOf(t, stream.string.slice(t.from, t.to));
  },
  tokenTable: TOKEN_TABLE,
  languageData: {
    closeBrackets: { brackets: ['(', '{', '"', '`'] },
  },
});

export const traceqlExtensions = (): Extension[] => [
  traceqlLanguage,
  syntaxHighlighting(promqlHighlight),
];
