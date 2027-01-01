/** The hue of a section for each kind of thing, the same on all pages of alerts; labels have theirs of the query pages. */
export const HUES = {
  rules: 1,
  queries: 1,
  condition: 5,
  /** Where alerts go. */
  routes: 1,
  points: 1,
  /** Alerts, whether they still fire or are over. */
  events: 1,
  labels: 4,
  muted: 3,
  /** When something begins: what comes, and a time to choose. */
  time: 6,
  repeats: 5,
  /** What is over has no colour: amber is for what ends soon. */
  past: 'none',
  reason: 1,
  /** What came of it: a chart, what was sent. */
  result: 1,
} as const;
