/**
 * A Logs panel's display (board spec v12, the log-display version, #298; v16, the log-view version,
 * #370; v17, the log-dedupe version, #372): its saved `vis.options` with the defaults. Wrap off,
 * newest first (the pager's `backward`), no row labels, the level tag, the minimap on, Prettify
 * JSON off (T26-010) and dedupe off (T26-025). The panel starts from these; a viewer's change is
 * the session's own and never saved.
 */
import type { VisOptions } from '../api/types';
import { dedupeModeOf, type DedupeMode } from '../logs/dedupe';

export interface LogDisplay {
  readonly wrap: boolean;
  /** The pager's direction: `backward` is newest first. */
  readonly direction: 'backward' | 'forward';
  /** The stream labels shown on each row, in order. */
  readonly rowLabels: readonly string[];
  /** `tag`: the level glyph tag in the gutter; `none`: no tag (the level stays for screen readers). */
  readonly level: 'tag' | 'none';
  /** The minimap column (T26-001). */
  readonly minimap: boolean;
  /** Prettify JSON (T26-009). */
  readonly prettify: boolean;
  /** Dedupe (T26-021). */
  readonly dedupe: DedupeMode;
}

const NONE: readonly string[] = Object.freeze([]);

export function logDisplay(o: VisOptions | undefined): LogDisplay {
  return {
    wrap: o?.wrap ?? false,
    direction: o?.order === 'oldest' ? 'forward' : 'backward',
    rowLabels: o?.rowLabels ?? NONE,
    level: o?.level ?? 'tag',
    minimap: o?.minimap ?? true,
    prettify: o?.prettify ?? false,
    dedupe: dedupeModeOf(o?.dedupe),
  };
}
