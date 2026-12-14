import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EmailHtml } from './EmailHtml';

afterEach(cleanup);

describe('EmailHtml (#709 §4.3, security)', () => {
  it('keeps allowed tags and styles only: no handler, script or image', () => {
    const { container } = render(
      <EmailHtml
        html={
          '<p style="color:red;position:fixed" onclick="x">a</p><script>s</script><img src="https://t">'
        }
      />,
    );
    const root = container.querySelector('[data-email-html]');
    const ps = root?.querySelectorAll('p') ?? [];
    expect(ps.length).toBe(1);
    const p = ps[0] as HTMLParagraphElement;
    expect(p.textContent).toBe('a');
    expect(p.getAttribute('style')).toBe('color: red;');
    expect(p.getAttribute('onclick')).toBeNull();
    expect(root?.querySelector('script')).toBeNull();
    expect(root?.querySelector('img')).toBeNull();
    expect(root?.textContent).toBe('a');
  });

  it('keeps an http link through the classifier and drops a script link', () => {
    const { container } = render(
      <EmailHtml
        html={'<a href="https://dash.example.test/x">ok</a><a href="javascript:alert(1)">no</a>'}
      />,
    );
    const as = container.querySelectorAll('a');
    expect(as[0]?.getAttribute('href')).toBe('https://dash.example.test/x');
    expect(as[1]?.getAttribute('href')).toBeNull();
  });
});
