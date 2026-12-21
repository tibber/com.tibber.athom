import {
  LIVE_CHECK_GIVE_UP_MS,
  isHomeAccessError,
  nextLiveCheckDelayMs,
} from './live-check-backoff';

const HOUR = 60 * 60 * 1000;

describe('nextLiveCheckDelayMs', () => {
  test('waits 1, 2, 4, 8 and 16 hours, then 24 hours each time', () => {
    const hours = [0, 1, 2, 3, 4, 5, 6, 40].map(
      (n) => nextLiveCheckDelayMs(n) / HOUR,
    );

    expect(hours).toEqual([1, 2, 4, 8, 16, 24, 24, 24]);
  });

  test('gives up 30 days after the first failure', () => {
    expect(LIVE_CHECK_GIVE_UP_MS).toBe(30 * 24 * HOUR);
  });
});

describe('isHomeAccessError', () => {
  const withCode = (code: string) => ({
    response: { errors: [{ extensions: { code } }] },
  });

  test('is true when the home is not found or the token is refused', () => {
    expect(isHomeAccessError(withCode('HOME_NOT_FOUND'))).toBe(true);
    expect(isHomeAccessError(withCode('UNAUTHENTICATED'))).toBe(true);
  });

  test('is false for other errors', () => {
    expect(isHomeAccessError(withCode('INTERNAL_SERVER_ERROR'))).toBe(false);
    expect(isHomeAccessError(new Error('network down'))).toBe(false);
    expect(isHomeAccessError(undefined)).toBe(false);
    expect(isHomeAccessError({ response: { errors: [] } })).toBe(false);
  });
});
