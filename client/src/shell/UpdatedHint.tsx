import { server, type ServerVersion } from '../app/serverVersion';

export function UpdatedHint(_: {
  readonly of?: ServerVersion;
  readonly onReload?: () => void;
}): null {
  void server;
  return null;
}
