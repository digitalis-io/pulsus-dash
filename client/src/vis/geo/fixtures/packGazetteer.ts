/**
 * The bundled gazetteer's form (T24 §5.12, by column) of a test gazetteer written by row
 * (`gaz-t.json`), as `tools/geo/build.py` `pack_gazetteer` makes it.
 */
export type GazetteerRow = readonly (string | number)[];

export function packGazetteer(
  tables: Readonly<Record<string, readonly GazetteerRow[]>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { v: 2, q: 100 };
  for (const [table, rows] of Object.entries(tables)) {
    // An empty table still has its columns; every table but `region` and `iata` has three texts.
    const width = rows[0]?.length ?? (table === 'region' || table === 'iata' ? 4 : 5);
    out[table] = Array.from({ length: width }, (_, c) =>
      c < width - 2
        ? rows.map((r) => r[c]).join('|')
        : rows.map((r, i) => Number(r[c]) - Number(rows[i - 1]?.[c] ?? 0)),
    );
  }
  return out;
}
