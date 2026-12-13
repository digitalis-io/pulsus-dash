/**
 * The canonical YAML of an alert rule (#672 §3.1, ALR-103, T11 §4.9): the TS twin of the server's
 * `internal/alerting/ruleyaml`, held to the same cases (`wire/fixtures/alert-rule-yaml/`,
 * unit:rule-yaml-canonical). The editor's "Rule as YAML" card shows the saved head with it, so
 * the card equals that rule's document in an export.
 *
 * `---`, then apiVersion, kind, metadata (uid, folder) and spec, in that order; every line ends in
 * `\n` with no trailing space. Keys are sorted by UTF-16 code units at every depth (the default
 * sort, RFC 8785), never in insertion order. A member is `key: scalar`, `key: {}` or `key: []`
 * when empty, else `key:` and its block 2 deeper; sequence items sit at their key's indent + 2 as
 * `- `, a mapping item's first member on the dash line, a sequence item's child on the next line.
 * Strings are always double-quoted; numbers are `String(n)` (RFC 8785 for a double); booleans
 * `true` and `false`; a null (or anything else JSON cannot hold) throws.
 */

const API_VERSION = 'dash.pulsus.io/v1';

/** Keys written plain unless reserved. */
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Keys a YAML 1.1 reader could take for a boolean or null: always quoted. */
const RESERVED = new Set(['y', 'n', 'yes', 'no', 'on', 'off', 'true', 'false', 'null']);

/** `s` double-quoted: `"` and `\` escaped, `\n` `\t` `\r`, other controls and U+2028, U+2029, U+FEFF as `\uXXXX`. */
function quoted(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || c === 0xfeff) {
      out += `\\u${c.toString(16).toUpperCase().padStart(4, '0')}`;
    } else out += ch;
  }
  return `${out}"`;
}

function key(k: string): string {
  return PLAIN_KEY.test(k) && !RESERVED.has(k.toLowerCase()) ? k : quoted(k);
}

type Obj = Readonly<Record<string, unknown>>;

function isObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function scalar(v: unknown): string {
  if (typeof v === 'string') return quoted(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('ruleYaml: a number JSON cannot hold');
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  throw new Error(v === null ? 'ruleYaml: null in the spec' : `ruleYaml: unexpected ${typeof v}`);
}

/** `v` after a `key:` or `-` at `indent`: ` scalar`, ` {}`, ` []`, or its block at indent + 2. */
function value(out: string[], line: string, indent: number, v: unknown): void {
  if (isObject(v)) {
    if (Object.keys(v).length === 0) {
      out.push(`${line} {}`);
      return;
    }
    out.push(line);
    mapping(out, indent + 2, v, null);
    return;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) {
      out.push(`${line} []`);
      return;
    }
    out.push(line);
    sequence(out, indent + 2, v);
    return;
  }
  out.push(`${line} ${scalar(v)}`);
}

/** `m`'s members at `indent`, keys sorted; with `dash` the first continues that `- ` line. */
function mapping(out: string[], indent: number, m: Obj, dash: string | null): void {
  const pad = ' '.repeat(indent);
  Object.keys(m)
    .sort()
    .forEach((k, i) => {
      const prefix = i === 0 && dash !== null ? dash : pad;
      value(out, `${prefix}${key(k)}:`, indent, m[k]);
    });
}

function sequence(out: string[], indent: number, s: readonly unknown[]): void {
  const dash = `${' '.repeat(indent)}-`;
  for (const it of s) {
    if (isObject(it) && Object.keys(it).length > 0) mapping(out, indent + 2, it, `${dash} `);
    else value(out, dash, indent, it);
  }
}

/** One rule's canonical YAML document, `---` first. */
export function ruleYamlDocument(uid: string, folder: string, spec: unknown): string {
  if (!isObject(spec)) throw new Error('ruleYaml: the spec is not an object');
  const out = [
    '---',
    `apiVersion: ${quoted(API_VERSION)}`,
    `kind: ${quoted('AlertRule')}`,
    'metadata:',
    `  uid: ${quoted(uid)}`,
    `  folder: ${quoted(folder)}`,
  ];
  value(out, 'spec:', 0, spec);
  return `${out.join('\n')}\n`;
}
