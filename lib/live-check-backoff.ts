import type { ClientError } from 'graphql-request';
import {
  ERROR_CODE_HOME_NOT_FOUND,
  ERROR_CODE_UNAUTHENTICATED,
} from './constants';

const HOUR_MS = 60 * 60 * 1000;

// Waits before each check while the home cannot be used for live data:
// 1, 2, 4, 8 and 16 hours, then every 24 hours
const FIRST_CHECK_HOURS = [1, 2, 4, 8, 16];
const LATER_CHECK_HOURS = 24;

// How long after the first failure a failing check is the last one
export const LIVE_CHECK_GIVE_UP_MS = 30 * 24 * HOUR_MS;

/**
 * The wait before the next check, given how many checks have been scheduled
 * since the first failure (0 for the first).
 */
export const nextLiveCheckDelayMs = (checksScheduled: number): number =>
  (FIRST_CHECK_HOURS[checksScheduled] ?? LATER_CHECK_HOURS) * HOUR_MS;

// The most a wait grows by, as a share of the wait
const SPREAD = 0.1;

/**
 * The wait with a random extra of up to 10% of it, so that devices that began
 * failing together do not check together. `random` returns a number from 0
 * up to, not including, 1.
 */
export const spreadLiveCheckDelayMs = (
  delayMs: number,
  random: () => number = Math.random,
): number => delayMs + Math.floor(random() * SPREAD * delayMs);

/**
 * True for the errors where Tibber says this home cannot be used: the home is
 * not found, or the access token is refused.
 */
export const isHomeAccessError = (e: unknown): boolean => {
  const code = (e as ClientError | undefined)?.response?.errors?.[0]?.extensions
    ?.code;
  return (
    code === ERROR_CODE_HOME_NOT_FOUND || code === ERROR_CODE_UNAUTHENTICATED
  );
};
