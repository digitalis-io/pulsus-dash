/**
 * Import from the Rules room (#682 §4.5, ALR-103, T11-020): a YAML file is previewed by a dry run
 * and committed with its digest; refused items block it, a changed import is previewed again and a
 * file over 16 MiB is refused before any request.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { ImportChangedError, type RuleImportItem, type RuleImportReport } from '../../api/types';
import { renderApp } from '../../test/renderApp';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const YAML = '---\napiVersion: "dash.pulsus.io/v1"\nkind: "AlertRule"\n';

function report(items: RuleImportItem[], dryRun = true): RuleImportReport {
  const count = (a: RuleImportItem['action']): number => items.filter((i) => i.action === a).length;
  return {
    dryRun,
    committable: items.every((i) => i.action !== 'refused'),
    digest: `sha256:${'ab'.repeat(32)}`,
    counts: {
      create: count('create'),
      update: count('update'),
      unchanged: count('unchanged'),
      restore: count('restore'),
      refused: count('refused'),
    },
    items,
  };
}

const PREVIEW: RuleImportItem[] = [
  { index: 0, line: 1, uid: 'cpu-hot', title: 'CPU hot', action: 'create' },
  {
    index: 1,
    line: 20,
    uid: 'checkout-5xx',
    title: 'Checkout 5xx',
    action: 'restore',
    boardMissing: [{ board: 'checkout', panel: 'p-1' }],
  },
  { index: 2, line: 40, uid: 'disk', title: 'Disk full', action: 'unchanged' },
];

/** Opens the Rules room's import dialog and chooses `file`; it returns the dialog. */
async function openAndChoose(api: StubApi, file: File) {
  const { user } = renderApp('/t/demo/alerts/rules', { api });
  await user.click(await screen.findByRole('button', { name: 'Import' }));
  const dialog = await screen.findByRole('dialog', { name: 'Import rules' });
  const input = dialog.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error('no file input');
  await user.upload(input, file);
  return { user, dialog };
}

const yamlFile = (): File => new File([YAML], 'rules.yaml', { type: 'application/yaml' });

describe('Rules room import (#682 §4.5, ALR-103)', () => {
  it('Import previews and commits', async () => {
    const api = new StubApi();
    const imported = vi
      .spyOn(api, 'importAlertRules')
      .mockResolvedValueOnce(report(PREVIEW))
      .mockResolvedValueOnce(report(PREVIEW, false));
    const { user, dialog } = await openAndChoose(api, yamlFile());
    expect(
      await within(dialog).findByText('1 new · 0 updated · 1 restored · 1 unchanged · 0 refused'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('New and restored rules start paused.')).toBeInTheDocument();
    expect(within(dialog).getByText('Unlinked · board missing')).toBeInTheDocument();
    expect(imported.mock.calls[0]?.slice(0, 2)).toEqual([YAML, { dryRun: true }]);
    await user.click(within(dialog).getByRole('button', { name: 'Import' }));
    await waitFor(() => {
      expect(imported).toHaveBeenCalledTimes(2);
    });
    expect(imported.mock.calls[1]?.slice(0, 2)).toEqual([
      YAML,
      { dryRun: false, digest: `sha256:${'ab'.repeat(32)}` },
    ]);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Import rules' })).not.toBeInTheDocument();
    });
    expect(await screen.findByText('Imported 2 rules.')).toBeInTheDocument();
  });

  it('Refused items block the import', async () => {
    const api = new StubApi();
    vi.spyOn(api, 'importAlertRules').mockResolvedValue(
      report([
        { index: 0, line: 1, uid: 'cpu-hot', title: 'CPU hot', action: 'create' },
        {
          index: 1,
          line: 20,
          uid: 'cpu-hot',
          title: 'CPU hot',
          action: 'refused',
          reason: 'duplicateUid',
        },
      ]),
    );
    const { dialog } = await openAndChoose(api, yamlFile());
    expect(await within(dialog).findByText('Repeated uid')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled();
  });

  it('Changed import previews again', async () => {
    const api = new StubApi();
    const imported = vi
      .spyOn(api, 'importAlertRules')
      .mockResolvedValueOnce(report(PREVIEW))
      .mockRejectedValueOnce(new ImportChangedError())
      .mockResolvedValueOnce(report(PREVIEW));
    const { user, dialog } = await openAndChoose(api, yamlFile());
    await within(dialog).findByText('1 new · 0 updated · 1 restored · 1 unchanged · 0 refused');
    await user.click(within(dialog).getByRole('button', { name: 'Import' }));
    expect(
      await within(dialog).findByText(
        'The import could not be applied as previewed; review again.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(imported).toHaveBeenCalledTimes(3);
    });
    expect(imported.mock.calls[2]?.slice(0, 2)).toEqual([YAML, { dryRun: true }]);
  });

  it('Large file is refused locally', async () => {
    const api = new StubApi();
    const imported = vi.spyOn(api, 'importAlertRules');
    const big = yamlFile();
    Object.defineProperty(big, 'size', { value: 16 * 1024 * 1024 + 1 });
    const { dialog } = await openAndChoose(api, big);
    expect(await within(dialog).findByText('Over 16 MiB.')).toHaveAttribute('role', 'alert');
    expect(imported).not.toHaveBeenCalled();
  });
});
