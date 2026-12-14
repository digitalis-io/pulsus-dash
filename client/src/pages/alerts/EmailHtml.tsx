/**
 * An email preview's HTML drawn as React elements (#709 §4.3): the CSP rules out an iframe's
 * `srcdoc`, and no HTML string ever reaches the DOM. parse5 reads the document (through
 * `parseHtmlDocument`, ADR-0024); styles are set through React's style prop (the CSSOM, which the
 * CSP's style-src allows, never a style attribute); the `<body>`'s
 * nodes are kept by an allowlist: these tags with their text, `href` only through the URL
 * classifier (T24-005), `style` only as these properties. Other tags are unwrapped (their
 * children kept); `script`, `style` and `img` are dropped with their content; every other
 * attribute is dropped.
 */
import { createElement, useMemo, type CSSProperties, type JSX, type ReactNode } from 'react';
import {
  parseHtmlDocument,
  type HtmlElement,
  type HtmlNode,
  type HtmlText,
} from '../../security/sanitise/findIframes';
import { classifyUrl } from '../../security/sanitise/url';

type Node = HtmlNode;
type Element = HtmlElement;

const TAGS: ReadonlySet<string> = new Set([
  'a',
  'b',
  'br',
  'div',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'hr',
  'i',
  'li',
  'ol',
  'p',
  'pre',
  'small',
  'span',
  'strong',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
]);
const DROPPED: ReadonlySet<string> = new Set([
  'script',
  'style',
  'img',
  'head',
  'title',
  'template',
]);
const VOID: ReadonlySet<string> = new Set(['br', 'hr']);
/** Tags whose whitespace text children React would refuse inside them. */
const TABLE: ReadonlySet<string> = new Set(['table', 'tbody', 'thead', 'tr']);

/** A style property kept: an exact name or a family prefix. */
const STYLE =
  /^(color|background-color|width|vertical-align|line-height|font(-[a-z]+)*|text(-[a-z]+)*|padding(-[a-z]+)?|margin(-[a-z]+)?|border(-[a-z]+)*)$/;
/** Values that could load or run anything are dropped. */
const UNSAFE_VALUE = /url\s*\(|expression|javascript:|@import|\\/i;

/** The kept declarations of a style attribute, as React's style object. */
export function styleOf(css: string): CSSProperties {
  const out: CSSProperties & Record<string, string> = {};
  for (const decl of css.split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const name = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!STYLE.test(name) || value === '' || UNSAFE_VALUE.test(value)) continue;
    out[name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  return out;
}

function attr(e: Element, name: string): string | undefined {
  return e.attrs.find((a) => a.name === name)?.value;
}

/** The React nodes of a parse5 node's children. */
function children(n: Node, parentTag: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const kids = 'childNodes' in n ? n.childNodes : [];
  kids.forEach((c, i) => {
    const k = `${key}.${i}`;
    if (c.nodeName === '#text') {
      const v = (c as HtmlText).value;
      if (TABLE.has(parentTag) && v.trim() === '') return;
      out.push(v);
      return;
    }
    if (!('tagName' in c)) return; // comments, doctypes
    const tag = c.tagName;
    if (DROPPED.has(tag)) return;
    if (!TAGS.has(tag)) {
      out.push(...children(c, parentTag, k));
      return;
    }
    const props: Record<string, unknown> = { key: k };
    const style = attr(c, 'style');
    if (style !== undefined) {
      const s = styleOf(style);
      if (Object.keys(s).length > 0) props['style'] = s;
    }
    if (tag === 'a') {
      const u = classifyUrl(attr(c, 'href') ?? '', window.location.origin);
      if (u.kind !== 'rejected') {
        props['href'] = u.href;
        props['target'] = '_blank';
        props['rel'] = 'noopener noreferrer';
      }
    }
    if ((tag === 'td' || tag === 'th') && attr(c, 'colspan') !== undefined) {
      const span = Number(attr(c, 'colspan'));
      if (Number.isInteger(span) && span > 0 && span <= 100) props['colSpan'] = span;
    }
    out.push(
      VOID.has(tag) ? createElement(tag, props) : createElement(tag, props, ...children(c, tag, k)),
    );
  });
  return out;
}

/** The `<body>` of a document. */
function bodyOf(html: string): Element | null {
  const doc = parseHtmlDocument(html);
  const htmlEl = doc.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'html');
  return (
    htmlEl?.childNodes.find((n): n is Element => 'tagName' in n && n.tagName === 'body') ?? null
  );
}

export function EmailHtml(p: { readonly html: string; readonly className?: string }): JSX.Element {
  const nodes = useMemo(() => {
    const body = bodyOf(p.html);
    return body === null ? [] : children(body, 'body', 'b');
  }, [p.html]);
  return (
    <div className={p.className} data-email-html="">
      {nodes}
    </div>
  );
}
