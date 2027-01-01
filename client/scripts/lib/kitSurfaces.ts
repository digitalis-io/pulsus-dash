/**
 * Who may draw a box itself (`kit-surface`, T08 §4.7): cards, panels and the heads of sections are parts of `src/kit`, and pages
 * are built of these, so all of them look alike. The style sheets here drew their own before that; each goes from its list as
 * it takes the part of the kit, and the check fails for one that is listed and has no need of it any more. None is added:
 * `unit:kit-surface` has the number of them. Taking a class from a listed sheet (`composes … from`) is drawing one's own too.
 */

/** What a box is drawn with. */
export const BOX = /^--(?:material-card|elevation-card)$/;
/** … or, piece by piece, in one rule: the ground of a card and its elevation. */
export const GROUND = /^--surface-1$/;
export const RAISED = /^--elevation-1$/;
/** What the head of a section is drawn with. Inside of one `--section-hue` is its own, which every page may use. */
export const HEAD = /^--section-hue-\d+$/;

export interface KitSurfaceLists {
  /** Style sheets that draw boxes of their own. */
  readonly boxes: readonly string[];
  /** … and those that take a section's hue by its number: for heads of their own, or for a sign that isn't a head. */
  readonly hues: readonly string[];
}

export const DRAW_THEIR_OWN: KitSurfaceLists = {
  boxes: [
    // These two put the pieces together themselves.
    'src/inspector/Inspector.module.css',
    'src/pages/alerts/ImportDialog.module.css',
    'src/pages/admin/Users.module.css',
    'src/pages/alerts/Alerts.module.css',
    'src/pages/alerts/NotificationPreviewDrawer.module.css',
    'src/pages/alerts/contacts/Contacts.module.css',
    'src/pages/alerts/history/Event.module.css',
    'src/pages/alerts/history/History.module.css',
    'src/pages/alerts/history/ShareButton.module.css',
    'src/pages/alerts/shared/Shared.module.css',
    'src/pages/alerts/silences/Form.module.css',
    'src/pages/alerts/silences/List.module.css',
    'src/pages/alerts/silences/parts.module.css',
    'src/pages/board/FieldsSection.module.css',
    'src/pages/board/StyleSection.module.css',
    'src/pages/board/history/History.module.css',
    'src/pages/boards/BoardsBrowser.module.css',
    'src/pages/import/ImportDialog.module.css',
    'src/pages/traces/map/MapPage.module.css',
    'src/pages/traces/one/OnePage.module.css',
  ],
  hues: [
    'src/pages/board/history/History.module.css',
    'src/pages/traces/map/MapPage.module.css',
    // The sign of a silence, of what is personal, and folders.
    'src/pages/alerts/silences/Mark.module.css',
    'src/shell/NotPrivate.module.css',
    'src/shell/PersonalMark.module.css',
    'src/shell/tree/BoardTree.module.css',
    'src/shell/tree/FolderGlyph.module.css',
  ],
};
