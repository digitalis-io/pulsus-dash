/** What is known of one's own changes of saved queries (T09-022 rule 8). */
import type { QueryClient } from '@tanstack/react-query';
import { Changes } from './saving';
import { States } from './states';

export interface Own {
  readonly states: States;
  readonly changes: Changes;
}

export function ownOf(_client: QueryClient, _tenant: string, _person: string): Own {
  return { states: new States(), changes: new Changes() };
}
