// moduleGraph test probe (#752 review r1): `node:stream` is imported for nothing, so the browser
// build's stand-in for it (`__vite-browser-external`) renders no code. The full graph still lists
// it, so the forbidden-module rule still finds it; the rendered view does not.
import 'node:stream';

document.title = 'external probe';
