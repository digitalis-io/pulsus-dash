import type { DataRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { RouterInstanceContext } from '../state/useLeaving';
import { Providers } from './providers';
import type { RouterDeps } from './router';

export function App({ deps, router }: { deps: RouterDeps; router: DataRouter }) {
  return (
    <Providers deps={deps}>
      <RouterInstanceContext.Provider value={router}>
        <RouterProvider router={router} />
      </RouterInstanceContext.Provider>
    </Providers>
  );
}
