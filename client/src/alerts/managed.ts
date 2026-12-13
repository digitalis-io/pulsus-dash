/**
 * A managed rule's label (#672 §3.4, T11 §4.9, T11-019): a rule whose `managedBy` is set takes no
 * edit from this UI. Git offers Propose change (it arrives with Git sync, M-UI6); Terraform and any
 * other source say who manages the rule.
 */
import { ta } from './t';

export interface ManagedLabel {
  readonly text: string;
  /** Whether Propose change is offered (Git only). */
  readonly propose: boolean;
}

/** `git:*` → Managed by Git; `terraform` or `terraform:*` → Terraform; other → its source; none → null. */
export function managedLabel(managedBy: string | undefined): ManagedLabel | null {
  if (managedBy === undefined || managedBy === '') return null;
  if (managedBy.startsWith('git:')) return { text: ta('alerts.managed.git'), propose: true };
  if (managedBy === 'terraform' || managedBy.startsWith('terraform:')) {
    return { text: ta('alerts.managed.terraform'), propose: false };
  }
  return { text: ta('alerts.managed.other'), propose: false };
}
