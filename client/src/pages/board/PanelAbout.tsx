import { chunkLoader } from '../../app/chunkLoader';
export const panelAboutLoader = chunkLoader(() => Promise.resolve(null));
export const PanelAbout = (_p: { description: string | undefined; title: string }): null => null;
