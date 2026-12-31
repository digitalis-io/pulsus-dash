/**
 * The one route of the traces (`query/traceql/*`, IA-022): it picks the page of the address, and loads that page's own
 * chunk. An address that is none of them is "Page not found", as everywhere.
 */
import type { JSX } from 'react';
import { useParams } from 'react-router';
import { chunkLoader, type ChunkLoader } from '../../app/chunkLoader';
import { useChunk } from '../../app/useChunk';
import { LoadFailed } from '../../kit/LoadFailed';
import { ShellNotFoundPage } from '../NotFoundPage';

const find = chunkLoader(() => import('./find/FindPage').then((m) => m.FindPage));
const one = chunkLoader(() => import('./one/OnePage').then((m) => m.OnePage));
const two = chunkLoader(() => import('./two/TwoPage').then((m) => m.TwoPage));
const map = chunkLoader(() => import('./map/MapPage').then((m) => m.MapPage));

/** Which page an address is, by what follows `query/traceql/`. */
type TracePlace =
  { readonly page: 'find' | 'two' | 'map' } | { readonly page: 'one'; readonly id: string };

const PLACES: Readonly<Record<string, 'find' | 'two' | 'map'>> = {
  '': 'find',
  compare: 'two',
  map: 'map',
};

function placeOf(splat: string): TracePlace | null {
  const rest = splat.replace(/\/$/, '');
  const id = /^trace\/([0-9a-f]{16}|[0-9a-f]{32})$/i.exec(rest)?.[1];
  if (id !== undefined) return { page: 'one', id: id.toLowerCase() };
  const page = Object.hasOwn(PLACES, rest) ? PLACES[rest] : undefined;
  return page === undefined ? null : { page };
}

function Loaded<P extends object>(p: {
  readonly from: ChunkLoader<(props: P) => JSX.Element>;
  readonly props: P;
}): JSX.Element {
  const chunk = useChunk(p.from);
  if (chunk.kind === 'failed') return <LoadFailed load={chunk} />;
  if (chunk.kind === 'loading') return <div aria-busy="true" />;
  const Page = chunk.value;
  return <Page {...p.props} />;
}

export function TracePages(): JSX.Element {
  const place = placeOf(useParams()['*'] ?? '');
  switch (place?.page) {
    case undefined:
      return <ShellNotFoundPage />;
    case 'find':
      return <Loaded key="find" from={find} props={{}} />;
    case 'one':
      return <Loaded key="one" from={one} props={{ id: place.id }} />;
    case 'two':
      return <Loaded key="two" from={two} props={{}} />;
    case 'map':
      return <Loaded key="map" from={map} props={{}} />;
  }
}
