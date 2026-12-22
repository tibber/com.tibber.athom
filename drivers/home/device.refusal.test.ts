// Keeps this file's declarations out of the global scope shared with the
// other spec files
export {};

jest.mock('../../lib/newrelic-transaction', () => ({
  startTransaction: (_n: string, _g: string, fn: () => unknown) => fn(),
  startSegment: (_n: string, _r: boolean, fn: () => unknown) => fn(),
  noticeError: jest.fn(),
  getUserAgent: () => 'test-agent',
}));

const mockPopulateCachedPriceInfos = jest.fn();
const mockGetConsumptionData = jest.fn();

jest.mock('../../lib/tibber-api', () => ({
  TibberApi: jest.fn().mockImplementation(() => ({
    populateCachedPriceInfos: mockPopulateCachedPriceInfos,
    getConsumptionData: mockGetConsumptionData,
    hourlyPrices: [],
  })),
}));

const mockCard = () => ({
  registerRunListener: jest.fn(),
  trigger: jest.fn().mockResolvedValue(undefined),
});

// Minimal Homey Device stand-in: only the surface HomeDevice touches while it
// updates
class FakeDevice {
  available = true;
  settings: Record<string, unknown> = {};
  homey = {
    // No consumption has been logged yet
    settings: { set: jest.fn(), get: jest.fn().mockReturnValue(undefined) },
    flow: {
      getDeviceTriggerCard: mockCard,
      getConditionCard: mockCard,
      getActionCard: mockCard,
    },
    platform: 'local',
    api: { realtime: jest.fn().mockResolvedValue(undefined) },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  };
  log = jest.fn();
  getData = () => ({ id: 'home-1', t: 'token-1', address: 'an address' });
  getName = () => 'Test home';
  getSetting = (key: string) => this.settings[key] ?? null;
  getAvailable = () => this.available;
  setUnavailable = jest.fn().mockImplementation(async () => {
    this.available = false;
  });
  setAvailable = jest.fn().mockImplementation(async () => {
    this.available = true;
  });
  setCapabilityValue = jest.fn().mockResolvedValue(undefined);
  hasCapability = (id: string) => id !== 'measure_temperature';
  addCapability = jest.fn().mockResolvedValue(undefined);
  removeCapability = jest.fn().mockResolvedValue(undefined);
}

jest.mock('homey', () => ({ Device: FakeDevice, env: {} }), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const HomeDeviceModule = require('./device');

type HomeDevice = FakeDevice & {
  onInit(): Promise<void>;
  onDeleted(): void;
};
const HomeDeviceClass: new () => HomeDevice = HomeDeviceModule;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function accessError(code: string) {
  return Object.assign(new Error(code), {
    response: { errors: [{ extensions: { code } }] },
  });
}

// Replaces the price fetch and returns the hours, counted from now, at which
// it was called
function recordUpdates(impl: () => Promise<unknown>) {
  const start = Date.now();
  const hours: number[] = [];
  mockPopulateCachedPriceInfos.mockImplementation(async () => {
    hours.push(Math.round((Date.now() - start) / HOUR));
    return impl();
  });
  return () => hours;
}

// Math.random spreads each wait, so most specs fix it at 0, which adds nothing
let randomSpy: jest.SpyInstance;
let consoleErrorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
  // An update with no prices logs an error to the console
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  randomSpy.mockRestore();
  consoleErrorSpy.mockRestore();
  jest.clearAllMocks();
  jest.useRealTimers();
});

describe.each([
  ['home not found', 'HOME_NOT_FOUND'],
  ['a refused token', 'UNAUTHENTICATED'],
])('HomeDevice when the update is answered with %s', (_name, code) => {
  test('is marked unavailable and updates again after 1, 2, 4, 8 and 16 hours, then daily, and stops after 30 days', async () => {
    const updatedAtHours = recordUpdates(async () => {
      throw accessError(code);
    });

    const device = new HomeDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(40 * DAY);

    expect(device.setUnavailable).toHaveBeenCalled();
    expect(device.setAvailable).not.toHaveBeenCalled();
    // The first update fails at 0 hours. The update that finds 30 days or more
    // gone since then is the last one: 5 with growing waits, then 29 daily
    // ones, 34 after the first.
    expect(updatedAtHours()).toHaveLength(35);
    expect(updatedAtHours().slice(0, 7)).toEqual([0, 1, 3, 7, 15, 31, 55]);
    expect(updatedAtHours()[34]).toBe(31 + 29 * 24);
  });

  test('is marked available when a later update works', async () => {
    mockPopulateCachedPriceInfos
      .mockRejectedValueOnce(accessError(code))
      .mockRejectedValueOnce(accessError(code))
      .mockResolvedValue(undefined);

    const device = new HomeDeviceClass();
    await device.onInit();
    expect(device.available).toBe(false);

    // The updates are at 0, 1 and 3 hours
    await jest.advanceTimersByTimeAsync(HOUR + 1000);
    expect(device.available).toBe(false);
    await jest.advanceTimersByTimeAsync(2 * HOUR);

    expect(device.setAvailable).toHaveBeenCalledTimes(1);
    expect(device.available).toBe(true);
  });

  test('goes back to hourly updates once an update works', async () => {
    mockPopulateCachedPriceInfos
      .mockRejectedValueOnce(accessError(code))
      .mockResolvedValue(undefined);

    const device = new HomeDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(HOUR + 1000);
    const callsAtRecovery = mockPopulateCachedPriceInfos.mock.calls.length;

    // The next update is at the next hour and up to 2.5 minutes
    await jest.advanceTimersByTimeAsync(HOUR + 3 * 60 * 1000);

    expect(mockPopulateCachedPriceInfos.mock.calls.length).toBe(
      callsAtRecovery + 1,
    );
  });

  test('starts again from 1 hour when it fails again after an update that worked', async () => {
    mockPopulateCachedPriceInfos
      .mockRejectedValueOnce(accessError(code))
      .mockRejectedValueOnce(accessError(code))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(accessError(code));

    const device = new HomeDeviceClass();
    await device.onInit();
    // Failed at 0 and 1 hour, worked at 3 hours, which schedules the next
    // update for the next full hour, at 4 hours
    await jest.advanceTimersByTimeAsync(3 * HOUR + 1000);
    expect(device.setAvailable).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(HOUR + 3 * 60 * 1000);
    const callsAtSecondFailure = mockPopulateCachedPriceInfos.mock.calls.length;
    expect(device.setUnavailable).toHaveBeenCalledTimes(3);

    // The first wait after a new failure is 1 hour, not 4
    await jest.advanceTimersByTimeAsync(HOUR + 1000);
    expect(mockPopulateCachedPriceInfos.mock.calls.length).toBe(
      callsAtSecondFailure + 1,
    );
  });

  test('counts the two causes as one failure', async () => {
    const causes = ['HOME_NOT_FOUND', 'UNAUTHENTICATED'];
    const updatedAtHours = recordUpdates(async () => {
      throw accessError(
        causes[mockPopulateCachedPriceInfos.mock.calls.length % 2],
      );
    });

    const device = new HomeDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(40 * DAY);

    expect(updatedAtHours()).toHaveLength(35);
    expect(updatedAtHours().slice(0, 7)).toEqual([0, 1, 3, 7, 15, 31, 55]);
  });

  test('is not updated again after it is deleted', async () => {
    mockPopulateCachedPriceInfos.mockRejectedValue(accessError(code));

    const device = new HomeDeviceClass();
    await device.onInit();
    device.onDeleted();
    const callsAtDelete = mockPopulateCachedPriceInfos.mock.calls.length;

    mockPopulateCachedPriceInfos.mockResolvedValue(undefined);
    await jest.advanceTimersByTimeAsync(5 * DAY);

    expect(mockPopulateCachedPriceInfos.mock.calls.length).toBe(callsAtDelete);
    expect(device.setAvailable).not.toHaveBeenCalled();
  });
});

describe.each([
  ['home not found', 'HOME_NOT_FOUND'],
  ['a refused token', 'UNAUTHENTICATED'],
])(
  'HomeDevice with prices cached when the consumption fetch is answered with %s',
  (_name, code) => {
    // With prices cached the price call makes no request and works, so the
    // consumption fetch is the only call of the update that is refused
    function consumptionRefused() {
      const start = Date.now();
      const hours: number[] = [];
      mockPopulateCachedPriceInfos.mockResolvedValue(undefined);
      mockGetConsumptionData.mockImplementation(async () => {
        hours.push(Math.round((Date.now() - start) / HOUR));
        throw accessError(code);
      });
      return () => hours;
    }

    function consumptionReportOn() {
      const device = new HomeDeviceClass();
      device.settings.enable_consumption_report = true;
      return device;
    }

    test('stays unavailable, updates again after 1, 2, 4, 8 and 16 hours, then daily, and stops after 30 days', async () => {
      const fetchedAtHours = consumptionRefused();

      const device = consumptionReportOn();
      await device.onInit();
      await jest.advanceTimersByTimeAsync(40 * DAY);

      // Marked unavailable by every refused update, and never available
      // in between
      expect(device.setUnavailable).toHaveBeenCalledTimes(35);
      expect(device.setAvailable).not.toHaveBeenCalled();
      expect(device.available).toBe(false);
      // The prices were fetched at each of those updates too
      expect(mockPopulateCachedPriceInfos.mock.calls.length).toBe(35);
      expect(fetchedAtHours()).toHaveLength(35);
      expect(fetchedAtHours().slice(0, 7)).toEqual([0, 1, 3, 7, 15, 31, 55]);
      expect(fetchedAtHours()[34]).toBe(31 + 29 * 24);
    });

    test('is marked available when a later consumption fetch works', async () => {
      consumptionRefused();
      mockGetConsumptionData
        .mockRejectedValueOnce(accessError(code))
        .mockRejectedValueOnce(accessError(code))
        .mockResolvedValue({ viewer: { home: null } });

      const device = consumptionReportOn();
      await device.onInit();
      expect(device.available).toBe(false);

      // The updates are at 0, 1 and 3 hours
      await jest.advanceTimersByTimeAsync(HOUR + 1000);
      expect(device.available).toBe(false);
      await jest.advanceTimersByTimeAsync(2 * HOUR);

      expect(device.setAvailable).toHaveBeenCalledTimes(1);
      expect(device.available).toBe(true);
    });
  },
);

describe('HomeDevice retry spread', () => {
  // Replaces the price fetch with a refusal and returns the waits, in
  // milliseconds, between the updates
  function recordWaits() {
    const times: number[] = [];
    mockPopulateCachedPriceInfos.mockImplementation(async () => {
      times.push(Date.now());
      throw accessError('UNAUTHENTICATED');
    });
    return () => times.slice(1).map((t, i) => t - times[i]);
  }

  test('adds a random share of up to 10% to each wait', async () => {
    randomSpy.mockReturnValue(0.5);
    const waits = recordWaits();

    const device = new HomeDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(5 * DAY);

    // 1, 2, 4, 8 and 16 hours, then 24 hours, each 5% longer
    const hours = waits()
      .slice(0, 7)
      .map((ms) => ms / HOUR);
    [1, 2, 4, 8, 16, 24, 24].forEach((h, i) =>
      expect(hours[i]).toBeCloseTo(h * 1.05, 6),
    );
  });

  test('never makes a wait more than 10% longer', async () => {
    randomSpy.mockReturnValue(0.999999);
    const waits = recordWaits();

    const device = new HomeDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(5 * DAY);

    waits()
      .slice(0, 7)
      .forEach((ms, i) => {
        const base = [1, 2, 4, 8, 16, 24, 24][i] * HOUR;
        expect(ms).toBeGreaterThan(base * 1.099);
        expect(ms).toBeLessThanOrEqual(base * 1.1);
      });
  });

  test('gives each update its own extra', async () => {
    randomSpy.mockReturnValueOnce(0.1).mockReturnValueOnce(0.9);
    const waits = recordWaits();

    const device = new HomeDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(8 * HOUR);

    const hours = waits()
      .slice(0, 2)
      .map((ms) => ms / HOUR);
    expect(hours[0]).toBeCloseTo(1.01, 6);
    expect(hours[1]).toBeCloseTo(2 * 1.09, 6);
  });
});

describe('HomeDevice availability', () => {
  test('is marked available at start when an earlier run left it unavailable', async () => {
    mockPopulateCachedPriceInfos.mockResolvedValue(undefined);

    const device = new HomeDeviceClass();
    device.available = false;
    await device.onInit();

    expect(device.setAvailable).toHaveBeenCalledTimes(1);
  });

  test('is not marked available again by each update while it is available', async () => {
    mockPopulateCachedPriceInfos.mockResolvedValue(undefined);

    const device = new HomeDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(3 * HOUR + 10 * 60 * 1000);

    expect(mockPopulateCachedPriceInfos.mock.calls.length).toBeGreaterThan(3);
    expect(device.setAvailable).not.toHaveBeenCalled();
    expect(device.setUnavailable).not.toHaveBeenCalled();
  });

  test('still updates when marking available fails', async () => {
    mockPopulateCachedPriceInfos.mockResolvedValue(undefined);

    const device = new HomeDeviceClass();
    device.available = false;
    device.setAvailable.mockRejectedValueOnce(new Error('homey'));
    await device.onInit();
    const callsAtStart = mockPopulateCachedPriceInfos.mock.calls.length;

    await jest.advanceTimersByTimeAsync(HOUR + 3 * 60 * 1000);

    expect(mockPopulateCachedPriceInfos.mock.calls.length).toBe(
      callsAtStart + 1,
    );
  });

  test('keeps the retry within 5 minutes for other errors, and does not mark it unavailable', async () => {
    // A retry 150 seconds on, halfway through its range
    randomSpy.mockReturnValue(0.5);
    mockPopulateCachedPriceInfos.mockRejectedValue(new Error('network down'));

    const device = new HomeDeviceClass();
    await device.onInit();
    const callsAtStart = mockPopulateCachedPriceInfos.mock.calls.length;

    await jest.advanceTimersByTimeAsync(HOUR);

    expect(mockPopulateCachedPriceInfos.mock.calls.length).toBe(
      callsAtStart + 24,
    );
    expect(device.setUnavailable).not.toHaveBeenCalled();
  });
});
