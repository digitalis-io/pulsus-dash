import type { Rolldown } from 'vite';

/** The geo-assets entry (vite.config.ts `input`): its own lazy entry, never in the initial group. */
export const GEO_ENTRY = /[\\/]src[\\/]vis[\\/]geo[\\/]urls\.ts$/;

/**
 * Plan #263: every module in the static closure of a user entry (`$initial`) is kept in one chunk,
 * which Rolldown folds into the `index` entry chunk. Without this group, Rolldown splits that
 * closure by importer set into about ten shared chunks, and each one is compressed on its own.
 * The `geo-assets` entry stays out: captured, it would take `index.html`'s place as the entry
 * (`missing-artefact:index.html`) and stop being the separate lazy entry `ci:bundle-size` requires.
 */
export const INITIAL_GROUP: Rolldown.CodeSplittingGroup = {
  name: 'shell',
  tags: ['$initial'],
  test: (id: string) => !GEO_ENTRY.test(id),
};

/**
 * #590: the list virtualiser (`@tanstack/virtual-core` and its React binding) is its own lazy
 * chunk, `virtual-*`. The board, Explore and Logs pages all render virtual lists, so it otherwise
 * sits in the chart chunk they share and pushes that chunk over its `lazyChunk` budget. It is
 * second in the group list, so a module of the initial closure stays in the `shell` group.
 */
export const VIRTUAL_GROUP: Rolldown.CodeSplittingGroup = {
  name: 'virtual',
  test: /[\\/]node_modules[\\/]@tanstack[\\/](react-)?virtual(-core)?[\\/]/,
};

/**
 * #60: the guard before a page leaves is shared by the board, the rule editor and the contact pages. The contacts group would take
 * it in as a dependency, and the board would load that whole chunk (`on-demand-in-route`), so it comes before it.
 */
export const LEAVE_GROUP: Rolldown.CodeSplittingGroup = {
  name: 'unsaved',
  test: /[\\/]src[\\/]state[\\/]leaveGuard\.ts$/,
};

/**
 * #764: what the contact point list, its editor and the routing page share is one chunk. By importer
 * set, Rolldown would cut it into three small ones that compress worse.
 * `FormSection` and `SeverityTag` stay out: the group takes in what its modules import, and with them the kit's section and
 * fields, which every board loads, would bring the contact points along.
 */
export const CONTACTS_GROUP: Rolldown.CodeSplittingGroup = {
  name: 'contacts',
  test: /[\\/]src[\\/](alerts[\\/]contacts|pages[\\/]alerts[\\/]shared(?![\\/](FormSection|SeverityTag)\.))[\\/]|[\\/]Contacts\.module\.css|[\\/]messages\.contacts\.ts/,
  minShareCount: 2,
};

/**
 * #968: the routes of silences and their one error, which the forms know too, are one chunk of 1 kB, not two: each more is a name in
 * the initial chunk's list of files.
 */
export const SILENCE_API_GROUP: Rolldown.CodeSplittingGroup = {
  name: 'silences-api',
  test: /[\\/]src[\\/]api[\\/](http[\\/])?silences\.ts$/,
};
