// Keeps this file's declarations out of the global scope shared with the
// other spec files
export {};

jest.mock('../../lib/newrelic-transaction', () => ({
  startTransaction: (_n: string, _g: string, fn: () => unknown) => fn(),
  startSegment: (_n: string, _r: boolean, fn: () => unknown) => fn(),
  noticeError: jest.fn(),
  getUserAgent: () => 'test-agent',
}));

const mockGetHomeFeatures = jest.fn();
const mockSubscribeToLive = jest.fn();

jest.mock('../../lib/tibber-api', () => ({
  TibberApi: jest.fn().mockImplementation(() => ({
    getHomeFeatures: mockGetHomeFeatures,
    subscribeToLive: mockSubscribeToLive,
    getDefaultToken: () => 'token-1',
  })),
}));

// Minimal Homey Device stand-in: only the surface WattyDevice touches
class FakeDevice {
  homey = {
    settings: {},
    flow: {
      getDeviceTriggerCard: () => ({
        trigger: jest.fn().mockResolvedValue(undefined),
      }),
    },
    platform: 'local',
    api: { realtime: jest.fn().mockResolvedValue(undefined) },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  };
  log = jest.fn();
  getData = () => ({ id: 'home-1', t: 'token-1' });
  getName = () => 'Test Watty';
  getSetting = (_key: string) => null;
  setUnavailable = jest.fn().mockResolvedValue(undefined);
  setAvailable = jest.fn().mockResolvedValue(undefined);
  setCapabilityValue = jest.fn().mockResolvedValue(undefined);
  hasCapability = () => false;
  addCapability = jest.fn().mockResolvedValue(undefined);
}

jest.mock('homey', () => ({ Device: FakeDevice, env: {} }), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const WattyDeviceModule = require('./device');

type WattyDevice = FakeDevice & {
  onInit(): Promise<void>;
  onDeleted(): void;
  subscribeCallback(result: unknown): Promise<void>;
};
const WattyDeviceClass: new () => WattyDevice = WattyDeviceModule;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function accessError(code: string) {
  return Object.assign(new Error(code), {
    response: { errors: [{ extensions: { code } }] },
  });
}

// Replaces getHomeFeatures and returns the hours, counted from now, at which
// it was called
function recordChecks(
  impl: (d: {
    setUnavailable(reason: string): Promise<void>;
  }) => Promise<unknown>,
) {
  const start = Date.now();
  const hours: number[] = [];
  mockGetHomeFeatures.mockImplementation(async (d) => {
    hours.push(Math.round((Date.now() - start) / HOUR));
    return impl(d);
  });
  return () => hours;
}

const fakeSubscription = () => ({
  subscribe: jest.fn().mockReturnValue({ unsubscribe: jest.fn() }),
});

function homeResponse(realTimeConsumptionEnabled: boolean | null) {
  return {
    viewer: {
      websocketSubscriptionUrl: 'wss://fake',
      home: { features: { realTimeConsumptionEnabled } },
    },
  };
}

// Math.random is what spreads each wait, so the specs that count hours fix it
// at 0, which adds nothing
let randomSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0);
  mockSubscribeToLive.mockReturnValue(fakeSubscription());
});

afterEach(() => {
  randomSpy.mockRestore();
  jest.clearAllMocks();
  jest.useRealTimers();
});

describe('WattyDevice availability', () => {
  test('is marked available when a later check says real time is on', async () => {
    mockGetHomeFeatures
      .mockResolvedValueOnce(homeResponse(false))
      .mockResolvedValue(homeResponse(true));

    const device = new WattyDeviceClass();
    await device.onInit();

    expect(device.setUnavailable).toHaveBeenCalledTimes(1);
    expect(device.setAvailable).not.toHaveBeenCalled();
    expect(mockSubscribeToLive).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(HOUR + 100);

    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
    expect(device.setAvailable).toHaveBeenCalledTimes(1);
  });

  test('is marked available when real time is back after 20 hours', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(20 * HOUR);
    expect(device.setAvailable).not.toHaveBeenCalled();

    // The checks so far were at 1, 3, 7 and 15 hours; the next is at 31
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    await jest.advanceTimersByTimeAsync(11 * HOUR + 1000);

    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
    expect(device.setAvailable).toHaveBeenCalledTimes(1);
  });

  test('is marked available when real time is back after 20 days', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(20 * DAY);
    expect(device.setAvailable).not.toHaveBeenCalled();

    // The daily checks are at 31 hours plus whole days: the next is at 487
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    await jest.advanceTimersByTimeAsync(7 * HOUR + 1000);

    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
    expect(device.setAvailable).toHaveBeenCalledTimes(1);
  });

  test('stays unavailable when real time is back only after the 30 days', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(31 * DAY);

    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    await jest.advanceTimersByTimeAsync(5 * DAY);

    expect(mockSubscribeToLive).not.toHaveBeenCalled();
    expect(device.setAvailable).not.toHaveBeenCalled();
  });

  test('starts again from 1 hour when it fails again after a check that worked', async () => {
    mockGetHomeFeatures
      .mockResolvedValueOnce(homeResponse(false))
      .mockResolvedValueOnce(homeResponse(false))
      .mockResolvedValueOnce(homeResponse(true));

    const device = new WattyDeviceClass();
    await device.onInit();
    // Failed at 0 and 1 hour, worked at 3 hours
    await jest.advanceTimersByTimeAsync(3 * HOUR + 1000);
    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);

    // Real time goes off again; the watchdog finds it 10 minutes on
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));
    await jest.advanceTimersByTimeAsync(11 * 60 * 1000);
    const callsAtSecondFailure = mockGetHomeFeatures.mock.calls.length;

    await jest.advanceTimersByTimeAsync(HOUR + 60 * 1000);
    expect(mockGetHomeFeatures.mock.calls.length).toBe(
      callsAtSecondFailure + 1,
    );
  });

  test('follows the same schedule when the home is not found, and stops after 30 days', async () => {
    const checkedAtHours = recordChecks(async (d) => {
      await d.setUnavailable(
        'Tibber home with specified id not found. Please re-add device.',
      );
      throw accessError('HOME_NOT_FOUND');
    });

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(40 * DAY);

    expect(checkedAtHours()).toHaveLength(35);
    expect(checkedAtHours().slice(0, 7)).toEqual([0, 1, 3, 7, 15, 31, 55]);
    expect(mockSubscribeToLive).not.toHaveBeenCalled();
  });

  test('follows the same schedule when the token is refused, and stops after 30 days', async () => {
    const checkedAtHours = recordChecks(async (d) => {
      await d.setUnavailable('Invalid access token. Please re-add device.');
      throw accessError('UNAUTHENTICATED');
    });

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(40 * DAY);

    expect(checkedAtHours()).toHaveLength(35);
    expect(checkedAtHours().slice(0, 7)).toEqual([0, 1, 3, 7, 15, 31, 55]);
    expect(mockSubscribeToLive).not.toHaveBeenCalled();
  });

  test('counts the three causes as one failure', async () => {
    const causes = [
      async () => homeResponse(false),
      async () => {
        throw accessError('HOME_NOT_FOUND');
      },
      async () => {
        throw accessError('UNAUTHENTICATED');
      },
    ];
    // One cause after another, so each of the three follows the others
    const checkedAtHours = recordChecks(async () =>
      causes[mockGetHomeFeatures.mock.calls.length % 3](),
    );

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(40 * DAY);

    expect(checkedAtHours()).toHaveLength(35);
    expect(checkedAtHours().slice(0, 7)).toEqual([0, 1, 3, 7, 15, 31, 55]);
  });

  test('keeps the 10-minute check for other errors', async () => {
    mockGetHomeFeatures.mockRejectedValue(new Error('network down'));

    const device = new WattyDeviceClass();
    await device.onInit();
    const callsAtStart = mockGetHomeFeatures.mock.calls.length;

    await jest.advanceTimersByTimeAsync(HOUR);

    // The first is at 10 to 10.2 minutes, then every 10 minutes
    expect(mockGetHomeFeatures.mock.calls.length).toBeGreaterThanOrEqual(
      callsAtStart + 5,
    );
  });

  test('goes back to the short watchdog interval once real time is back', async () => {
    mockGetHomeFeatures
      .mockResolvedValueOnce(homeResponse(false))
      .mockResolvedValue(homeResponse(true));

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(HOUR + 100);
    const callsAfterRecovery = mockGetHomeFeatures.mock.calls.length;

    await jest.advanceTimersByTimeAsync(15 * 60 * 1000);

    expect(mockGetHomeFeatures.mock.calls.length).toBeGreaterThan(
      callsAfterRecovery,
    );
  });

  test('says real time is not enabled while it is off', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();

    expect(device.setUnavailable).toHaveBeenCalledWith(
      'Real time consumption is not enabled for this home. Turn it on and restart the Tibber app on Homey. The device stops checking after 30 days.',
    );
  });

  test('is marked available at start when real time is on', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));

    const device = new WattyDeviceClass();
    await device.onInit();

    expect(device.setAvailable).toHaveBeenCalledTimes(1);
    expect(device.setUnavailable).not.toHaveBeenCalled();
  });

  test('is not marked available while real time is off', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(HOUR + 100);

    expect(device.setAvailable).not.toHaveBeenCalled();
  });

  test('still subscribes when marking available fails', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));

    const device = new WattyDeviceClass();
    device.setAvailable.mockRejectedValueOnce(new Error('homey'));
    await device.onInit();

    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
  });

  test('is marked available when a later check works after the home was not found', async () => {
    mockGetHomeFeatures.mockImplementationOnce(
      async (d: { setUnavailable(reason: string): Promise<void> }) => {
        await d.setUnavailable(
          'Tibber home with specified id not found. Please re-add device.',
        );
        throw Object.assign(new Error('Home not found'), {
          response: { errors: [{ extensions: { code: 'HOME_NOT_FOUND' } }] },
        });
      },
    );
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));

    const device = new WattyDeviceClass();
    await device.onInit();

    expect(device.setUnavailable).toHaveBeenCalledTimes(1);
    expect(device.setAvailable).not.toHaveBeenCalled();

    // The first wait is 1 hour
    await jest.advanceTimersByTimeAsync(HOUR + 1000);

    expect(device.setAvailable).toHaveBeenCalledTimes(1);
    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
  });
});

describe('WattyDevice retry spread', () => {
  // Replaces getHomeFeatures with a refusal and returns the waits, in
  // milliseconds, between the calls
  function recordWaits() {
    const times: number[] = [];
    mockGetHomeFeatures.mockImplementation(async (d) => {
      times.push(Date.now());
      await d.setUnavailable('Invalid access token. Please re-add device.');
      throw accessError('UNAUTHENTICATED');
    });
    return () => times.slice(1).map((t, i) => t - times[i]);
  }

  test('adds a random share of up to 10% to each wait', async () => {
    randomSpy.mockReturnValue(0.5);
    const waits = recordWaits();

    const device = new WattyDeviceClass();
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

    const device = new WattyDeviceClass();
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

  test('gives each check its own extra', async () => {
    // The first call is the device's own start-up jitter
    randomSpy
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0.1)
      .mockReturnValueOnce(0.9)
      .mockReturnValue(0);
    const waits = recordWaits();

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(HOUR * 8);

    const hours = waits()
      .slice(0, 2)
      .map((ms) => ms / HOUR);
    expect(hours[0]).toBeCloseTo(1.01, 6);
    expect(hours[1]).toBeCloseTo(2 * 1.09, 6);
  });
});

describe('WattyDevice when deleted', () => {
  test('stops checking while real time is off, and never subscribes', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    device.onDeleted();
    const callsAtDelete = mockGetHomeFeatures.mock.calls.length;

    // Real time comes back after the device is gone
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    await jest.advanceTimersByTimeAsync(5 * HOUR);

    expect(mockGetHomeFeatures.mock.calls.length).toBe(callsAtDelete);
    expect(mockSubscribeToLive).not.toHaveBeenCalled();
    expect(device.setAvailable).not.toHaveBeenCalled();
  });

  test('does not subscribe when deleted while it is being marked available', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    let markAvailable!: () => void;

    const device = new WattyDeviceClass();
    device.setAvailable.mockReturnValue(
      new Promise<void>((resolve) => {
        markAvailable = resolve;
      }),
    );
    const started = device.onInit();
    await jest.advanceTimersByTimeAsync(0);
    expect(device.setAvailable).toHaveBeenCalledTimes(1);

    device.onDeleted();
    markAvailable();
    await started;

    expect(mockSubscribeToLive).not.toHaveBeenCalled();
  });

  test('does not subscribe when deleted while a check is in flight', async () => {
    let answer!: (response: unknown) => void;
    mockGetHomeFeatures.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );

    const device = new WattyDeviceClass();
    const started = device.onInit();
    device.onDeleted();
    answer(homeResponse(true));
    await started;
    await jest.advanceTimersByTimeAsync(HOUR);

    expect(mockSubscribeToLive).not.toHaveBeenCalled();
    expect(device.setAvailable).not.toHaveBeenCalled();
    expect(mockGetHomeFeatures).toHaveBeenCalledTimes(1);
  });

  test('stops checking when deleted while it is being marked unavailable', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));
    let markUnavailable!: () => void;

    const device = new WattyDeviceClass();
    device.setUnavailable.mockReturnValue(
      new Promise<void>((resolve) => {
        markUnavailable = resolve;
      }),
    );
    const started = device.onInit();
    await jest.advanceTimersByTimeAsync(0);
    expect(device.setUnavailable).toHaveBeenCalledTimes(1);

    device.onDeleted();
    markUnavailable();
    await started;
    const callsAtDelete = mockGetHomeFeatures.mock.calls.length;

    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    await jest.advanceTimersByTimeAsync(5 * HOUR);

    expect(mockGetHomeFeatures.mock.calls.length).toBe(callsAtDelete);
    expect(mockSubscribeToLive).not.toHaveBeenCalled();
  });

  test('stops checking when deleted after a subscription error', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));

    const device = new WattyDeviceClass();
    await device.onInit();
    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);

    // The error callback schedules a resubscribe 5 to 120 seconds later
    const onError =
      mockSubscribeToLive.mock.results[0].value.subscribe.mock.calls[0][1];
    onError(new Error('Unexpected server response: 503'));
    device.onDeleted();
    const callsAtDelete = mockGetHomeFeatures.mock.calls.length;

    await jest.advanceTimersByTimeAsync(5 * HOUR);

    expect(mockGetHomeFeatures.mock.calls.length).toBe(callsAtDelete);
    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
  });
});

describe('WattyDevice power from a live reading', () => {
  const measurePowerCalls = (d: FakeDevice) =>
    d.setCapabilityValue.mock.calls.filter(([id]) => id === 'measure_power');

  let device: WattyDevice;

  beforeEach(async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    device = new WattyDeviceClass();
    await device.onInit();
  });

  test('a reading with power sets power', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 250 } },
    });

    expect(measurePowerCalls(device)).toEqual([['measure_power', 250]]);
  });

  test('a reading with no measurement sets no capability', async () => {
    await device.subscribeCallback({ data: { liveMeasurement: null } });
    await jest.advanceTimersByTimeAsync(0);

    expect(device.setCapabilityValue).not.toHaveBeenCalled();
  });

  test('a reading with no power value sets no power but still sets the rest', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { currentL1: 4.2 } },
    });

    expect(measurePowerCalls(device)).toEqual([]);
    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'measure_current.L1',
      4.2,
    );
  });

  test('0 W with no production seen yet sets 0 W', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: null } },
    });

    expect(measurePowerCalls(device)).toEqual([['measure_power', 0]]);
  });

  test('0 W replaces an earlier higher reading', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 2000 } },
    });
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', 2000],
      ['measure_power', 0],
    ]);
  });

  test('a reading with null total consumption does not throw and still sets power', async () => {
    await expect(
      device.subscribeCallback({
        data: {
          liveMeasurement: {
            power: 100,
            accumulatedConsumption: null,
            lastMeterConsumption: 7,
          },
        },
      }),
    ).resolves.toBeUndefined();

    expect(measurePowerCalls(device)).toEqual([['measure_power', 100]]);
    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'meter_power.imported',
      7,
    );
    expect(device.setCapabilityValue).not.toHaveBeenCalledWith(
      'meter_power',
      expect.anything(),
    );
  });

  test('a reading with meter values and no cost sets the meter values', async () => {
    await device.subscribeCallback({
      data: {
        liveMeasurement: {
          power: 250,
          lastMeterConsumption: 1234.567,
          lastMeterProduction: 89.1,
        },
      },
    });

    expect(device.addCapability).toHaveBeenCalledWith('meter_power.imported');
    expect(device.addCapability).toHaveBeenCalledWith('meter_power.exported');
    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'meter_power.imported',
      1234.57,
    );
    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'meter_power.exported',
      89.1,
    );
    expect(device.setCapabilityValue).not.toHaveBeenCalledWith(
      'accumulatedCost',
      expect.anything(),
    );
  });

  test('production is reported as negative power', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });

    expect(measurePowerCalls(device)).toEqual([['measure_power', -300]]);
  });

  test('a reading with no power value updates nothing once production has been seen', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { currentL1: 4.2 } },
    });

    expect(measurePowerCalls(device)).toEqual([['measure_power', -300]]);
  });

  test('0 W shows 0 once production has been seen and has stopped', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 0 } },
    });
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', -300],
      ['measure_power', 0],
      ['measure_power', 0],
    ]);
  });

  test('0 W shows the production a reading skipped by the throttle carried', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 100 } },
    });
    await jest.advanceTimersByTimeAsync(5 * 1000);
    // Skipped: inside the 30-second throttle
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    await jest.advanceTimersByTimeAsync(30 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', 100],
      ['measure_power', -300],
    ]);
  });

  test('0 W shows the last production when production is reported less often than the throttle', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    // The next reading is past the 30-second throttle and has no production
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', -300],
      ['measure_power', -300],
    ]);
  });

  test('0 W does not show a production value seen more than 60 seconds ago', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    await jest.advanceTimersByTimeAsync(61 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', -300],
      ['measure_power', 0],
    ]);
  });

  test('0 W shows the production seen within the last 60 seconds, and 0 W after that', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    await jest.advanceTimersByTimeAsync(60 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', -300],
      ['measure_power', -300],
      ['measure_power', 0],
    ]);
  });

  test('a later production of 0, in a reading the throttle drops, clears the production', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 100 } },
    });
    await jest.advanceTimersByTimeAsync(5 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    await jest.advanceTimersByTimeAsync(5 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 0 } },
    });
    await jest.advanceTimersByTimeAsync(25 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0 } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', 100],
      ['measure_power', 0],
    ]);
  });

  test('a null production does not clear the production', async () => {
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: 300 } },
    });
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: { liveMeasurement: { power: 0, powerProduction: null } },
    });

    expect(measurePowerCalls(device)).toEqual([
      ['measure_power', -300],
      ['measure_power', -300],
    ]);
  });
});
