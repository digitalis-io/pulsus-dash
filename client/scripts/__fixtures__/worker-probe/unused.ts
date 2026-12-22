// moduleGraph test probe (#752): used only behind a build-time constant that folds to false, as the
// http build's `StubApi` is, so it renders no code.
export class Unused {
  readonly name = 'unused';
}
