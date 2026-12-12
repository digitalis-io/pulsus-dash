/** A managed rule's label (#672): stub, tests first. */
export interface ManagedLabel {
  readonly text: string;
  readonly propose: boolean;
}

export function managedLabel(_managedBy: string | undefined): ManagedLabel | null {
  return null;
}
