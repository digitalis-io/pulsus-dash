/**
 * The sign-in card (#60), in plain DOM: the sign-in page loads no framework, and in the application the
 * same card covers a page whose session has ended (`veil.ts`). It is a real form, for password managers.
 * What is typed is in its fields only, and in the body of the request.
 */
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import { options, signIn, type Answer } from './answers';
import styles from './signin.module.css';
import { say, text, waitTime, weak } from './text';

export interface CardOptions {
  readonly title?: string;
  readonly intro?: string;
  /** Whose page it is: the e-mail stands there and can't be changed. */
  readonly email?: string;
  /** Leaves the page to another account; asked for first, since it loses the changes. */
  readonly other?: { readonly loses: string; readonly go: () => void };
  /** Said when sign-in turns out to be off. */
  readonly offIntro?: string;
  readonly onSignedIn: (user: string) => void;
  readonly onOff: () => void;
  /** Somebody types: the scene behind stands still. */
  readonly onTyping?: () => void;
}

export interface Card {
  readonly el: HTMLElement;
  /** Puts the focus into the first empty field. */
  readonly focus: () => void;
  destroy(): void;
}

type Child = Node | string | null;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string>>,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children.filter((c) => c !== null));
  return el;
}

const style = (name: string): { class: string } => ({ class: cx(styles[name]) });

/** How long the button is off in a longer wait. Then the server is asked again, which costs nothing: an administrator may have let them in. */
const OFF_MS = 5000;

let ids = 0;

interface Field {
  readonly box: HTMLElement;
  readonly label: HTMLLabelElement;
  readonly input: HTMLInputElement;
}

function field(label: string, attrs: Readonly<Record<string, string>>): Field {
  const id = `sign-in-${String(++ids)}`;
  const name = h('label', { for: id, ...style('label') }, label);
  const input = h('input', { id, ...style('input'), ...attrs });
  return { box: h('div', style('field'), name, input), label: name, input };
}

const password = (label: string, name: string, complete: string): Field =>
  field(label, { type: 'password', name, autocomplete: complete, required: '' });

export function signInCard(o: CardOptions): Card {
  const title = h(
    'h1',
    { ...style('title'), id: `sign-in-${String(++ids)}` },
    o.title ?? text.title,
  );
  const intro = h('p', style('intro'), o.intro ?? '');
  const email = field(text.email, {
    type: 'text',
    name: 'username',
    inputmode: 'email',
    autocomplete: 'username',
    autocapitalize: 'none',
    spellcheck: 'false',
    required: '',
  });
  const pass = password(text.password, 'password', 'current-password');
  const own = password(text.own, 'new-password', 'new-password');
  const again = password(text.again, 'new-password-again', 'new-password');
  const rules = h('p', { ...style('hint'), id: `sign-in-${String(++ids)}` }, text.rules);
  // The focus goes straight there: it says what is wanted, and the rules.
  intro.id = `sign-in-${String(++ids)}`;
  own.input.setAttribute('aria-describedby', `${intro.id} ${rules.id}`);
  const error = h('div', { ...style('error'), id: `sign-in-${String(++ids)}`, role: 'alert' });
  const submit = h('button', { type: 'submit', ...style('submit') }, text.submit);
  const forgotten = h('p', style('hint'), text.forgotten);
  const foot = h('div', style('foot'));
  const form = h(
    'form',
    {
      class: cx(styles['form'], StateEncoding.failing.className),
      novalidate: '',
      'aria-labelledby': title.id,
    },
    email.box,
    pass.box,
    error,
    submit,
    forgotten,
  );
  const body = h('div', style('body'), form, foot);
  const el = h(
    'div',
    style('card'),
    h('span', { ...style('glyph'), 'aria-hidden': 'true' }),
    title,
    intro,
    body,
  );
  if (o.email !== undefined) {
    email.input.value = o.email;
    email.input.readOnly = true;
  }

  let gone = false;
  let busy = false;
  /** An own password is asked for beside the temporary one. */
  let choosing = false;
  let timer = 0;

  const fields = [email.input, pass.input, own.input, again.input];
  const focus = (): void => {
    if (gone) return;
    const open = fields.filter((f) => f.isConnected && !f.readOnly);
    (open.find((f) => f.value === '') ?? open[0] ?? el.querySelector('button'))?.focus();
  };

  const clear = (): void => {
    window.clearInterval(timer);
    timer = 0;
    error.replaceChildren();
    for (const f of fields) {
      f.removeAttribute('aria-invalid');
      f.removeAttribute('aria-errormessage');
    }
    submit.disabled = false;
  };
  /** Says what is wrong, at a field if it is about one. */
  const fail = (what: Child, at?: HTMLInputElement): void => {
    clear();
    error.append(
      h('span', { 'aria-hidden': 'true' }, StateEncoding.failing.glyph),
      h('span', {}, what),
    );
    if (at === undefined) return;
    at.setAttribute('aria-invalid', 'true');
    at.setAttribute('aria-errormessage', error.id);
    at.focus();
    at.select();
  };
  /** Counts down in sight; a screen reader hears it once. */
  const wait = (why: 'wait' | 'many', seconds: number): void => {
    const from = Date.now();
    const end = from + seconds * 1000;
    const now = (): string => {
      const left = Math.max(1, Math.ceil((end - Date.now()) / 1000));
      return say(text[why], { time: waitTime(left) });
    };
    const seen = h('span', { 'aria-hidden': 'true' }, now());
    const all = document.createDocumentFragment();
    all.append(h('span', style('heard'), now()), seen);
    fail(all);
    submit.disabled = true;
    timer = window.setInterval(() => {
      if (Date.now() < end) {
        seen.textContent = now();
        if (Date.now() >= from + OFF_MS) submit.disabled = false;
        return;
      }
      clear();
      if (document.activeElement === document.body) focus();
    }, 250);
  };

  /** Replaces the form with a notice and what can be done. */
  const notice = (heading: string, lines: Child[], label: string, go: () => void): void => {
    clear();
    title.textContent = heading;
    intro.textContent = '';
    const act = h('button', { type: 'button', ...style('submit') }, label);
    act.addEventListener('click', go);
    body.replaceChildren(...lines.filter((x) => x !== null), act);
    act.focus();
  };
  const off = (): void => {
    notice(
      text.offTitle,
      [h('p', style('said'), [text.off, o.offIntro ?? ''].join(' ').trim())],
      text.offGo,
      o.onOff,
    );
  };
  const look = async (): Promise<void> => {
    const x = await options();
    if (gone || x === null) return;
    if (!x.sign_in) off();
    else if (!x.ready) {
      notice(
        text.nobodyTitle,
        [h('p', style('said'), text.nobody), h('code', style('command'), text.command)],
        text.nobodyAgain,
        () => {
          location.reload();
        },
      );
    }
  };

  const choose = (): void => {
    choosing = true;
    clear();
    title.textContent = text.ownTitle;
    intro.textContent = text.ownIntro;
    pass.label.textContent = text.temporary;
    pass.input.readOnly = true;
    email.input.readOnly = true;
    own.box.append(rules);
    pass.box.after(own.box, again.box);
    submit.textContent = text.ownSubmit;
    forgotten.remove();
    own.input.focus();
  };

  const answered = (a: Answer): void => {
    switch (a.kind) {
      case 'ok':
        for (const f of [pass, own, again]) f.input.value = '';
        o.onSignedIn(a.user);
        return;
      case 'own':
        choose();
        return;
      case 'weak':
        fail(weak[a.rule] ?? text.rules, own.input);
        return;
      case 'wait':
        wait(a.why, a.seconds);
        return;
      case 'off':
        off();
        return;
      case 'wrong':
        if (choosing) {
          // The temporary password has run out meanwhile, or somebody has set another.
          pass.input.readOnly = false;
        }
        fail(text.wrong, pass.input);
        return;
      case 'proxies':
      case 'origin':
        fail(text[a.kind]);
        return;
      default:
        fail(text.away);
    }
  };

  const send = async (): Promise<void> => {
    if (busy || submit.disabled) return;
    if (email.input.value.trim() === '') {
      fail(text.noEmail, email.input);
      return;
    }
    if (pass.input.value === '') {
      fail(text.noPassword, pass.input);
      return;
    }
    if (choosing && own.input.value !== again.input.value) {
      fail(text.differ, again.input);
      return;
    }
    clear();
    busy = true;
    submit.setAttribute('aria-disabled', 'true');
    submit.textContent = text.busy;
    const a = await signIn(
      email.input.value,
      pass.input.value,
      choosing ? own.input.value : undefined,
    );
    if (gone) return;
    busy = false;
    submit.removeAttribute('aria-disabled');
    submit.textContent = choosing ? text.ownSubmit : text.submit;
    answered(a);
  };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void send();
  });
  form.addEventListener('input', (e) => {
    o.onTyping?.();
    if (!globalThis.isSecureContext) return;
    // Another account needn't wait, and another password may be a new one; the time stays in sight.
    if (timer === 0 || e.target === email.input) clear();
    else submit.disabled = false;
  });

  const { other } = o;
  if (other !== undefined) {
    const button = (label: string, go: () => void): HTMLButtonElement => {
      const b = h('button', { type: 'button', ...style('plain') }, label);
      b.addEventListener('click', go);
      return b;
    };
    const first = button(text.other, () => {
      const back = button(text.discardBack, () => {
        foot.replaceChildren(first);
        first.focus();
      });
      foot.replaceChildren(
        h('p', { ...style('said'), role: 'alert' }, other.loses),
        h('div', style('pair'), back, button(text.discardGo, other.go)),
      );
      back.focus();
    });
    foot.append(first);
  }

  if (globalThis.isSecureContext) void look();
  else {
    fail(text.insecure);
    submit.disabled = true;
  }
  return {
    el,
    focus,
    destroy() {
      gone = true;
      window.clearInterval(timer);
      for (const f of [pass, own, again]) f.input.value = '';
      el.remove();
    },
  };
}
