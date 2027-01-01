/** The pages of a board's history, below `board/:uid/history`. */
import { useParams } from 'react-router';
import { ShellNotFoundPage } from '../../NotFoundPage';
import { HistoryPage } from './HistoryPage';

export function HistoryPages() {
  const { '*': rest, uid = '', tenant = '' } = useParams();
  if (rest !== undefined && rest !== '') return <ShellNotFoundPage />;
  // One for each board: what is open in it is its own.
  return <HistoryPage key={uid} uid={uid} tenant={tenant} />;
}
