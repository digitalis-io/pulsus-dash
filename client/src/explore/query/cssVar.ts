/** A ref that gives an element a custom property through CSSOM, as `style-src 'self'` allows (T08-023). */
export const cssVar =
  (name: `--${string}`, value: string) =>
  (el: HTMLElement | null): void => {
    el?.style.setProperty(name, value);
  };
