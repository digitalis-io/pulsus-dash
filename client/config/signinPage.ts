/**
 * The sign-in page, `signin.html` (#60), beside `index.html` in every build. It has a build of its own:
 * as a second input of the application's it would share the application's one initial chunk
 * (`config/chunks.ts`), and somebody who isn't signed in would load all of it. It runs once the
 * application's files are written, into the same directory, before the server's build signs them.
 */
import { build, type Plugin } from 'vite';
import { shortClassNames } from './classNames.ts';

export const SIGNIN_MANIFEST = '.vite/signin.json';

/** The page's head: nothing is painted before the script has chosen the theme; what to load ahead. */
function head(files: readonly string[]): Plugin {
  return {
    name: 'dash-signin-head',
    transformIndexHtml: {
      order: 'post',
      handler: (html) => {
        const out = html
          .replace('<script type="module"', '<script type="module" blocking="render"')
          .replace(
            '</head>',
            `  <meta name="pulsus-app" content="${files.join(' ')}" />\n  </head>`,
          );
        if (!out.includes('blocking="render"')) throw new Error('signin.html has no module script');
        return out;
      },
    },
  };
}

export function signinPage(root: string): Plugin {
  let outDir = '';
  let files: string[] = [];
  let failed = false;
  return {
    name: 'dash-signin-page',
    apply: 'build',
    configResolved(c) {
      outDir = c.build.outDir;
    },
    writeBundle(_options, bundle) {
      const entry = Object.values(bundle).find(
        (o) =>
          o.type === 'chunk' && o.isEntry && o.facadeModuleId?.endsWith('/index.html') === true,
      );
      if (entry?.type !== 'chunk') this.error('the build has no index.html to load ahead');
      files = [entry.fileName, ...(entry.viteMetadata?.importedCss ?? [])].map((f) => `/${f}`);
    },
    buildEnd(error) {
      failed = error !== undefined;
    },
    async closeBundle() {
      if (failed || files.length === 0) return;
      await build({
        root,
        configFile: false,
        logLevel: 'warn',
        plugins: [shortClassNames(root), head(files)],
        build: {
          outDir,
          emptyOutDir: false,
          copyPublicDir: false,
          assetsInlineLimit: 0,
          manifest: SIGNIN_MANIFEST,
          modulePreload: { polyfill: false },
          rolldownOptions: {
            input: `${root}signin.html`,
            output: {
              entryFileNames: 'assets/signin-[hash].js',
              chunkFileNames: 'assets/signin-[hash].js',
              assetFileNames: 'assets/[name]-[hash][extname]',
            },
          },
        },
      });
    },
  };
}
