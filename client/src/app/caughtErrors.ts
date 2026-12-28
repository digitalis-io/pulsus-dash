/**
 * The errors that an error boundary caught, on the console as React's own report has them. A boundary that tries
 * again by itself (`PanelBoundary`, #888) says of each whether it is news.
 */
interface Reports {
  /** Whether this error hasn't been reported yet. */
  readonly isNews?: (error: unknown) => boolean;
}

export function reportCaught(
  error: unknown,
  info: { readonly componentStack?: string | undefined; readonly errorBoundary?: unknown },
): void {
  const from = info.errorBoundary as Reports | undefined;
  if (from?.isNews?.(error) === false) return;
  console.error(error, info.componentStack ?? '');
}
