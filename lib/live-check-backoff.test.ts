import {
  LIVE_CHECK_GIVE_UP_MS,
  isHomeAccessError,
  nextLiveCheckDelayMs,
  spreadLiveCheckDelayMs,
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

describe('spreadLiveCheckDelayMs', () => {
  test('adds nothing when the random number is 0', () => {
    expect(spreadLiveCheckDelayMs(HOUR, () => 0)).toBe(HOUR);
  });

  test('adds a share of up to 10% of the wait', () => {
    expect(spreadLiveCheckDelayMs(HOUR, () => 0.5)).toBe(HOUR * 1.05);
    expect(spreadLiveCheckDelayMs(10 * HOUR, () => 0.25)).toBe(
      10 * HOUR * 1.025,
    );
  });

  test('adds less than 10% at the top of the range', () => {
    const delay = spreadLiveCheckDelayMs(HOUR, () => 0.9999999);

    expect(delay).toBeGreaterThan(HOUR * 1.099);
    expect(delay).toBeLessThan(HOUR * 1.1);
  });

  test('uses Math.random when no random function is given', () => {
    const spy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      expect(spreadLiveCheckDelayMs(HOUR)).toBe(HOUR * 1.05);
    } finally {
      spy.mockRestore();
    }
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
