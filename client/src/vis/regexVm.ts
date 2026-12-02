/** The portable regex matcher (stub). */
export interface Program {
  readonly size: number;
}

export function compileRegex(p: string): Program | null {
  void p;
  return null;
}

export function fullMatch(prog: Program, s: string): boolean {
  void prog;
  void s;
  return false;
}
