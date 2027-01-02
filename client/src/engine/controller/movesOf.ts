/**
 * The moves that the browser gives as the one `e`, in their order: itself where it has no others. With their `timeStamp`,
 * when the pointer was there, they give a drag's speed (T24-091, T26-063): a busy page hears of moves late, and of several at once.
 */
export function movesOf(e: PointerEvent): readonly PointerEvent[] {
  // Absent in some browsers outside a secure context.
  const all = (e as Partial<PointerEvent>).getCoalescedEvents?.call(e) ?? [];
  // Without their own times they say nothing of its speed.
  return all.length === 0 || all.some((m) => !(m.timeStamp > 0)) ? [e] : all;
}
