/**
 * Stands in for `@internationalized/date`'s `createCalendar` in a build (#777,
 * `config/slimPackages.ts`). The app's locale is `en-GB` (`app/providers.tsx`), whose calendar is
 * Gregorian, so the date picker never asks for one of the package's twelve other calendars.
 */
import { GregorianCalendar } from '@internationalized/date';

export const createCalendar = (): GregorianCalendar => new GregorianCalendar();
