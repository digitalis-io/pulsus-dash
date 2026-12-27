/** What a source's data source speaks (#888). `sourceLang` alone decides it, for all that asks something. */
import { text } from './json';

/** `unknown`: the file states a type that nobody knows here. Such a query never runs as one of metrics or logs. */
export type SourceLang =
  'promql' | 'logql' | 'sql' | 'traces' | 'profiles' | 'expression' | 'other' | 'unknown';

/** Whether queries of the language run here. */
export const runsHere = (lang: SourceLang | null): lang is 'promql' | 'logql' =>
  lang === 'promql' || lang === 'logql';

const words = (s: string): string[] => s.split(' ');
/** The types by name, exactly: one that only holds such a name may speak anything. */
const TYPES = new Map<string, SourceLang>([
  ['prometheus', 'promql'],
  ['victoriametrics-metrics-datasource', 'promql'],
  ['victoriametrics-datasource', 'promql'],
  ['loki', 'logql'],
  ['__expr__', 'expression'],
  // Its logs have a language of their own.
  ...words('victoriametrics-logs-datasource').map((t) => [t, 'other'] as const),
  ...words('tempo jaeger zipkin').map((t) => [t, 'traces'] as const),
  ...words('pyroscope phlare parca').map((t) => [t, 'profiles'] as const),
  ...words('mysql postgres mssql').map((t) => [t, 'sql'] as const),
  ...words(
    'influxdb graphite elasticsearch opensearch opentsdb cloudwatch stackdriver testdata',
  ).map((t) => [t, 'other'] as const),
]);
/** Plugins of a vendor, `<vendor>-<name>-datasource`, by their name. */
const PLUGINS = new Map<string, SourceLang>([
  ['amazonprometheus', 'promql'],
  ['azureprometheus', 'promql'],
  ...words('pyroscope').map((t) => [t, 'profiles'] as const),
  ...words('x-ray xray').map((t) => [t, 'traces'] as const),
  ...words(
    'clickhouse postgresql mysql mssql sqlite bigquery snowflake oracle athena redshift databricks',
  ).map((t) => [t, 'sql'] as const),
  ...words('opensearch testdata infinity json simplejson timestream').map(
    (t) => [t, 'other'] as const,
  ),
]);

function langOfType(type: string): SourceLang {
  const plugin = /^[a-z0-9]+-(.+)-datasource$/.exec(type)?.[1] ?? '';
  return TYPES.get(type) ?? PLUGINS.get(plugin) ?? 'unknown';
}

/** The name of the variable a data source is chosen by, `$name` or `${name}`; '' for none. */
export function sourceVariable(ds: unknown): string {
  const s = typeof ds === 'string' ? ds : text(ds, 'uid');
  const m = /^\$(?:\{([A-Za-z_]\w*)(?::\w+)?\}|([A-Za-z_]\w*))$/.exec(s);
  return m?.[1] ?? m?.[2] ?? '';
}

/** The type of each data source variable, by its name. */
export type SourceTypes = ReadonlyMap<string, string>;

/** Stands for the panel's own sources, or for several. */
const NO_TYPE = new Set(['', 'datasource', 'mixed']);

/** The stated type of a data source, its own or that of the variable that chooses it; '' when the file has none. */
function typeOf(ds: unknown, chosen: SourceTypes): string {
  const type = text(ds, 'type');
  if (!NO_TYPE.has(type)) return type;
  const v = sourceVariable(ds);
  if (v !== '') return chosen.get(v) ?? '';
  // Old files have a name only. That of a source is often its type's, as the source of the format gives it.
  const name = (typeof ds === 'string' ? ds : text(ds, 'uid')).toLowerCase();
  return TYPES.has(name) ? name : '';
}

/** The type that the first of `dss` states that states one: a query's own data source, then its panel's. */
export function sourceType(dss: readonly unknown[], chosen: SourceTypes): string {
  for (const ds of dss) {
    const type = typeOf(ds, chosen);
    if (type !== '') return type;
  }
  return '';
}

/** The language of that type; null when the file says nothing, so that only the text can tell. */
export function sourceLang(dss: readonly unknown[], chosen: SourceTypes): SourceLang | null {
  const type = sourceType(dss, chosen);
  return type === '' ? null : langOfType(type);
}

/** A type as a note may show it. */
export const typeName = (type: string): string =>
  /^[A-Za-z_][\w.-]{0,60}$/.test(type) ? type : 'unknown';
