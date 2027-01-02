/** What the user's role allows (#60, ADR-0089). The server decides; here it only shows what it would refuse. */
import { createContext, useContext } from 'react';

export const PERMISSIONS = [
  'board.write',
  'alert.rule.write',
  'alert.ack',
  'alert.silence',
  'alert.contact.read',
  'alert.contact.write',
  'alert.policy.read',
  'alert.policy.write',
  'user.manage',
  'audit.read',
  'retention.write',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** What the session's user holds. Undefined allows all: sign-in is off, or the server doesn't say. */
export type Held = readonly string[] | undefined;

export const can = (held: Held, p: Permission): boolean => held === undefined || held.includes(p);

/** Set by `Providers`, from the session. */
export const HeldContext = createContext<Held>(undefined);

export const useCan = (p: Permission): boolean => can(useContext(HeldContext), p);
