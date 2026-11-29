/** The table filter expression (T22 §4.7.2): stub until #413's implementation. */
export type ExprResult = { readonly ok: true } | { readonly ok: false; readonly message: string };
export function parseExpr(text: string): ExprResult {
  void text;
  return { ok: true };
}
