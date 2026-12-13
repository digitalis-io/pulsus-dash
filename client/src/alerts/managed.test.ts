import { describe, expect, it } from 'vitest';
import { managedLabel } from './managed';

describe('managedLabel (#672 §3.4, T11 §4.9)', () => {
  it('managedLabel', () => {
    expect(managedLabel('git:x')).toEqual({ text: 'Managed by Git', propose: true });
    expect(managedLabel('terraform')).toEqual({ text: 'Managed by Terraform', propose: false });
    expect(managedLabel('terraform:y')).toEqual({ text: 'Managed by Terraform', propose: false });
    expect(managedLabel('other:z')).toEqual({ text: 'Managed by its source', propose: false });
    expect(managedLabel('')).toBeNull();
    expect(managedLabel(undefined)).toBeNull();
  });
});
