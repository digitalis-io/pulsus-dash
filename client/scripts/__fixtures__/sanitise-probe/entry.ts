// unit:sanitise-bundle probe entry (plan #198 Part 2a §3.6): the sanitiser modules as a lazy chunk.
// The app's entry chunk holds `t` and the message catalogue (the `$initial` group, #263), so the
// probe's entry holds them too and the lazy chunk is measured without them.
import { t } from '../../../src/i18n/t.ts';

document.body.addEventListener('click', () => {
  void import('./sanitise.ts').then((m) => {
    console.log(t('panel.loading'), m.run(document.body.textContent));
  });
});
