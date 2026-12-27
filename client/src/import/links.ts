export const safeLink = (s: string): { text: string; secret: boolean } => ({
  text: s,
  secret: false,
});
export const scrub = safeLink;
