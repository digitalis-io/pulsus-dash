/** What a source's data source speaks (#888): its type, or what its name or the query itself tells. */
import { text } from './json';

export type SourceLang =
  'promql' | 'logql' | 'sql' | 'traces' | 'profiles' | 'expression' | 'other';

const TYPES: readonly (readonly [RegExp, SourceLang])[] = [
  // Plugins of one family: the store of logs or traces has the name of the one of metrics in its own.
  [/loki|victorialogs|victoriametrics-logs/i, 'logql'],
  [/tempo|jaeger|zipkin|tracing|victoriametrics-traces/i, 'traces'],
  [/prometheus|mimir|cortex|thanos|victoriametrics/i, 'promql'],
  [/pyroscope|phlare|parca/i, 'profiles'],
  [/clickhouse|postgres|mysql|mssql|sqlite|bigquery|snowflake|oracle|sql/i, 'sql'],
  [/^__expr__$/, 'expression'],
  [
    /influx|graphite|elasticsearch|opensearch|cloudwatch|stackdriver|azure|testdata|infinity|json/i,
    'other',
  ],
];

export function langOfType(type: string): SourceLang | null {
  return TYPES.find(([re]) => re.test(type))?.[1] ?? null;
}

/** The name of the variable a data source is chosen by, `$name` or `${name}`; '' for none. */
export function sourceVariable(ds: unknown): string {
  const s = typeof ds === 'string' ? ds : text(ds, 'uid');
  const m = /^\$(?:\{([A-Za-z_]\w*)(?::\w+)?\}|([A-Za-z_]\w*))$/.exec(s);
  return m?.[1] ?? m?.[2] ?? '';
}

/** Whether a data source has a type of its own that nothing here knows. */
export function isAlien(ds: unknown): boolean {
  const type = text(ds, 'type');
  return type !== '' && !['datasource', 'mixed'].includes(type) && langOfType(type) === null;
}

/** The language of a data source; `chosen` has that of each data source variable. */
export function langOfSource(
  ds: unknown,
  chosen: ReadonlyMap<string, SourceLang>,
): SourceLang | null {
  const type = text(ds, 'type');
  const byType = type === 'datasource' || type === 'mixed' ? null : langOfType(type);
  if (byType !== null) return byType;
  const v = sourceVariable(ds);
  if (v !== '') return chosen.get(v) ?? null;
  const name = typeof ds === 'string' ? ds : text(ds, 'uid');
  return name.startsWith('--') ? null : langOfType(name);
}
