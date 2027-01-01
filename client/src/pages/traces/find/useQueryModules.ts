/**
 * TraceQL and its editor for the find page (ADR-0018 §5): both imports start with the page. The page needs neither: without
 * the editor the text is a plain field, and the controls work all the same.
 */
import { useEffect, useState } from 'react';
import { LANGUAGES } from '../../../editor/lang/index';
import type { QueryLanguage } from '../../../editor/lang/types';

type Editor = (typeof import('../../../editor/traceqlEditor'))['TraceQLEditor'];

export interface QueryModules {
  /** Tells where in the text an error is. */
  readonly lang: QueryLanguage | null;
  /** `failed`: it couldn't be loaded. */
  readonly Editor: Editor | 'failed' | null;
}

export function useQueryModules(): QueryModules {
  const [modules, setModules] = useState<QueryModules>({ lang: null, Editor: null });
  useEffect(() => {
    let live = true;
    const put = (p: Partial<QueryModules>): void => {
      if (live) setModules((m) => ({ ...m, ...p }));
    };
    LANGUAGES.traceql().then(
      (lang) => {
        put({ lang });
      },
      () => undefined,
    );
    import('../../../editor/traceqlEditor').then(
      (m) => {
        put({ Editor: m.TraceQLEditor });
      },
      () => {
        put({ Editor: 'failed' });
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return modules;
}
