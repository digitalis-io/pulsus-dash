/** Texts remembered of a visit. */
const MOST = 200;

/** Keeps `value` of a text, for the last few texts. */
export function remember<V>(m: Map<string, V>, key: string, value: V): void {
  m.delete(key);
  m.set(key, value);
  if (m.size > MOST) m.delete(m.keys().next().value ?? '');
}
