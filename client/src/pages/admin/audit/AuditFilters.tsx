/** The row over the audit log: who, what kind of change and of what, the one thing or token that is chosen, and the export. */
import { useQuery } from '@tanstack/react-query';
import { useRef, type JSX, type ReactNode } from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { AuditChange, AuditFilter, AuditFormat, AuditKind } from '../../../api/audit';
import { useApi } from '../../../app/providers';
import { auditChanges, auditKinds } from '../../../i18n/messages.audit';
import { Bar, ChipRow } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { SetChip } from '../../../kit/FieldChip';
import { Icon } from '../../../kit/Icon';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';
import { Select, type SelectOption } from '../../../kit/Select';
import { AUDIT_CHANGES, AUDIT_KINDS } from '../../../state/useAuditParams';
import { tau, thing } from './words';

const ALL = 'all';

/** Everybody who can have done something: people, and programs by their service accounts. */
function usePeople(isOn: boolean): readonly SelectOption<string>[] {
  const api = useApi();
  const q = useQuery({
    queryKey: ['auditPeople'],
    enabled: isOn,
    queryFn: async ({ signal }) => {
      const [people, programs] = await Promise.all([
        api.users().then((u) => u.list(signal)),
        api.tokens().then((a) => a.accounts(signal)),
      ]);
      const group = (name: string, all: readonly { id: string; name: string }[]) =>
        all.map((x) => ({ id: x.id, label: x.name, group: name }));
      return [...group(tau('people'), people), ...group(tau('programs'), programs)];
    },
  });
  return q.data ?? [];
}

export function AuditFilters({
  filter: f,
  set,
  nameOf,
  hasPeople,
  toList,
  isExporting,
  onExport,
  onStop,
  others,
}: {
  readonly filter: AuditFilter;
  readonly set: (p: Partial<AuditFilter>) => void;
  /** The name of somebody, a token or a thing, as the entries that are there have it. */
  readonly nameOf: (what: 'actor' | 'token' | 'thing') => string | undefined;
  readonly hasPeople: boolean;
  /** Puts the focus on the list, when what had it goes. */
  readonly toList: () => void;
  readonly isExporting: boolean;
  readonly onExport: (format: AuditFormat) => void;
  readonly onStop: () => void;
  /** What else can be done, before the export. */
  readonly others: ReactNode;
}): JSX.Element {
  const exportButton = useRef<HTMLButtonElement>(null);
  const people = usePeople(hasPeople);
  const isListed = f.actor === '' || people.some((p) => p.id === f.actor);
  const any = { id: ALL, label: tau('all') } as const;
  const one = f.subject !== '' ? 'subject' : 'resource';
  const [kind = '', ...id] = f.resource.split(':');
  return (
    <Bar
      label={tau('actions')}
      chosen={
        <ChipRow>
          {(hasPeople || f.actor !== '') && (
            <Select
              isChip
              label={tau('who')}
              value={f.actor === '' ? ALL : f.actor}
              options={[
                any,
                ...(isListed ? [] : [{ id: f.actor, label: nameOf('actor') ?? tau('unknown') }]),
                ...people,
              ]}
              onChange={(id) => {
                set({ actor: id === ALL ? '' : id });
              }}
            />
          )}
          <Select<AuditChange | typeof ALL>
            isChip
            label={tau('change')}
            value={f.change === '' ? ALL : f.change}
            options={[any, ...AUDIT_CHANGES.map((id) => ({ id, label: auditChanges[id] }))]}
            onChange={(id) => {
              set({ change: id === ALL ? '' : id });
            }}
          />
          <Select<AuditKind | typeof ALL>
            isChip
            label={tau('kind')}
            value={f.kind === '' ? ALL : f.kind}
            options={[any, ...AUDIT_KINDS.map((id) => ({ id, label: auditKinds[id] }))]}
            onChange={(id) => {
              set({ kind: id === ALL ? '' : id });
            }}
          />
          {f[one] !== '' && (
            <SetChip
              name={tau('only')}
              value={
                nameOf('thing') ??
                (kind === '' ? tau('thisThing') : thing({ kind, id: id.join(':') }))
              }
              press={null}
              remove={{
                label: tau('only.remove'),
                run: (byKey) => {
                  if (byKey) toList();
                  set({ subject: '', resource: '' });
                },
              }}
            />
          )}
          {f.token !== '' && (
            <SetChip
              name={tau('token')}
              value={nameOf('token') ?? tau('thisThing')}
              press={null}
              remove={{
                label: tau('only.remove'),
                run: (byKey) => {
                  if (byKey) toList();
                  set({ token: '' });
                },
              }}
            />
          )}
        </ChipRow>
      }
      actions={
        <>
          {others}
          {isExporting && (
            <Button
              onPress={() => {
                // This button goes.
                exportButton.current?.focus();
                onStop();
              }}
            >
              {tau('export.stop')}
            </Button>
          )}
          <MenuTrigger>
            <Button ref={exportButton} isPending={isExporting}>
              {tau('export')}
              <Icon name="chevron-down" />
            </Button>
            <Popover placement="bottom end">
              <Menu aria-label={tau('export')}>
                {(['csv', 'jsonl'] as const).map((format) => (
                  <MenuItem
                    key={format}
                    id={format}
                    onAction={() => {
                      onExport(format);
                    }}
                  >
                    {tau(`export.${format}`)}
                  </MenuItem>
                ))}
              </Menu>
            </Popover>
          </MenuTrigger>
        </>
      }
    />
  );
}
