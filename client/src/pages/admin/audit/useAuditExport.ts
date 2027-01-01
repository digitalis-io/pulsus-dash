/** The export of the audit log as a file (ENT-018). The file is saved only when it is whole; whoever leaves the page ends it. */
import { useEffect, useRef, useState } from 'react';
import type { AuditFilter, AuditFormat, AuditWindow } from '../../../api/audit';
import { useApi } from '../../../app/providers';
import { download } from '../../alerts/download';
import { reasonOf } from './auditText';
import { tau, type AuditTextId } from './words';

const SAYS: Readonly<Record<string, AuditTextId>> = {
  'audit.slow': 'slow',
  'audit.export.busy': 'export.busy',
  cut: 'export.cut',
};

export interface AuditExport {
  readonly isBusy: boolean;
  /** How it goes, or how the last one went; '': nothing to say. */
  readonly said: string;
  readonly run: (f: AuditFilter, w: AuditWindow, format: AuditFormat) => Promise<void>;
  readonly stop: () => void;
}

export function useAuditExport(): AuditExport {
  const api = useApi();
  const [state, setState] = useState<{ isBusy: boolean; said: string }>({
    isBusy: false,
    said: '',
  });
  const running = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      running.current?.abort();
    },
    [],
  );
  const run: AuditExport['run'] = async (f, w, format) => {
    const own = new AbortController();
    running.current?.abort();
    running.current = own;
    setState({ isBusy: true, said: tau('export.busyHere') });
    let said = '';
    try {
      const file = await (await api.audit()).export(f, w, format, own.signal);
      if (!own.signal.aborted) {
        const name = `audit-log.${format}`;
        download(file, name);
        said = tau('export.done', { name });
      }
    } catch (e) {
      said = tau(SAYS[reasonOf(e)] ?? 'export.failed');
    }
    if (!own.signal.aborted) setState({ isBusy: false, said });
  };
  const stop = (): void => {
    running.current?.abort();
    setState({ isBusy: false, said: tau('export.stopped') });
  };
  return { ...state, run, stop };
}
