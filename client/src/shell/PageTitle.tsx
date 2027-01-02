/**
 * The page title shown in the header `<h1>` and in `document.title` ("<title> · Pulsus Dash").
 * Pages call `usePageTitle(title)`; outside the shell only `document.title` is set. What a page puts in `InTitle` stands in
 * the header in place of the title, which stays the heading for who can't see it.
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../i18n/start';

interface PageTitleState {
  title: string;
  setTitle: (title: string) => void;
  /** The header's empty element beside the title. */
  place: HTMLElement | null;
  setPlace: (place: HTMLElement | null) => void;
}

const PageTitleContext = createContext<PageTitleState | null>(null);

export function PageTitleProvider({ children }: { children: ReactNode }) {
  const [title, setTitle] = useState('');
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ title, setTitle, place, setPlace }), [title, place]);
  return <PageTitleContext.Provider value={value}>{children}</PageTitleContext.Provider>;
}

export function usePageTitle(title: string): void {
  const setTitle = useContext(PageTitleContext)?.setTitle;
  useEffect(() => {
    setTitle?.(title);
    document.title = t('app.documentTitle', { title });
  }, [setTitle, title]);
}

export function usePageTitleValue() {
  const c = useContext(PageTitleContext);
  return { title: c?.title ?? '', setPlace: c?.setPlace };
}

export function InTitle({ children }: { children: ReactNode }) {
  const place = useContext(PageTitleContext)?.place;
  return place == null ? null : createPortal(children, place);
}
