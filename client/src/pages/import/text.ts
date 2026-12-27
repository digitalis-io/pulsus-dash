/** The words of the import dialog (#888 part B): `t` over `messages.importScreen.ts`, and failures in words. */
import type { Job } from '../../import/jobs';
import { ServerError } from '../../import/run';
import { fieldMessage } from '../../boards/fieldMessages';
import { boardTreeMessages } from '../../i18n/messages.boardTree';
import { importScreenMessages, type ImportScreenMessageId } from '../../i18n/messages.importScreen';
import { fill } from '../../i18n/t';

export function ti(
  id: ImportScreenMessageId,
  values?: Readonly<Record<string, string | number>>,
): string {
  return fill(importScreenMessages[id], values);
}

/** `one` for 1, else `many` with its number. */
export const count = (
  n: number,
  one: ImportScreenMessageId,
  many: ImportScreenMessageId,
): string => (n === 1 ? ti(one) : ti(many, { n }));

/** The title of the panel that a pointer of the spec is about. */
function panelAt(job: Job, pointer: string): string | null {
  const m = /^(?:\/sections\/(\d+))?\/panels\/(\d+)(?:\/|$)/.exec(pointer);
  if (m === null) return null;
  const from = m[1] === undefined ? job.spec : job.spec.sections[Number(m[1])];
  return from?.panels[Number(m[2])]?.title ?? null;
}

const reason = (key: string): string =>
  Object.hasOwn(boardTreeMessages, key)
    ? boardTreeMessages[key as keyof typeof boardTreeMessages]
    : fieldMessage(key);

/** Why a request came to nothing; `job`: the board it was about. */
export function failureText(e: unknown, job?: Job): string {
  if (!(e instanceof ServerError)) return ti(job === undefined ? 'noAnswerPlain' : 'noAnswer');
  const [f] = e.fields;
  if (f?.pointer.startsWith('/import') === true && f.key === 'board.json.unknownKey')
    return ti('oldServer');
  if (e.status === 400 && f !== undefined) {
    const panel = job === undefined ? null : panelAt(job, f.pointer);
    const why = reason(f.key);
    return panel === null
      ? ti('refused', { why })
      : ti('refusedPanel', { panel: panel === '' ? ti('untitled') : panel, why });
  }
  if (e.status === 403) return ti('notAllowed');
  if (e.status === 404) return ti('noFolder');
  if (e.status === 413) return ti('boardTooLarge');
  return ti('serverFault', { status: e.status });
}
