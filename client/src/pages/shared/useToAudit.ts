/** The way into the audit log from elsewhere (ENT-018), for who may read it; null for everybody else. */
import { useNavigate } from 'react-router';
import type { AuditFilter } from '../../api/audit';
import { useCan } from '../../app/can';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';

/** One of the filters; none for the whole log. */
export type AuditOnly = Partial<Pick<AuditFilter, 'actor' | 'token' | 'resource'>>;

export function useToAudit() {
  const mayAudit = useCan('audit.read');
  const { tenant } = useShellRoute();
  const { search } = useTimeContext();
  const navigate = useNavigate();
  if (!mayAudit) return null;
  // Few changes are of the last hour.
  const to = (only: AuditOnly = {}) => ({
    pathname: `/t/${tenant}/admin/audit`,
    search: contextSearchString({ ...search, from: 'now-30d', to: 'now' }, Object.entries(only)),
  });
  return { to, go: (only: AuditOnly): void => void navigate(to(only)) };
}
