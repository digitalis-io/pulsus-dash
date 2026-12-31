/** `names/no-built-in-names`; it finds nothing yet. */
import type { Linter } from 'eslint';

export const noBuiltInNames: Linter.Config = { files: ['**/*.ts'] };
