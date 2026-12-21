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

beforeEach(() => {
  jest.useFakeTimers();
  mockSubscribeToLive.mockReturnValue(fakeSubscription());
});

afterEach(() => {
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

  test('checks every hour for 24 hours, then stops while real time stays off', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    const callsAtStart = mockGetHomeFeatures.mock.calls.length;

    await jest.advanceTimersByTimeAsync(24 * HOUR + 1000);

    // One check each hour for 24 hours, the last of them the one that stops
    expect(mockGetHomeFeatures.mock.calls.length).toBe(callsAtStart + 24);

    await jest.advanceTimersByTimeAsync(5 * HOUR);
    expect(mockGetHomeFeatures.mock.calls.length).toBe(callsAtStart + 24);
    expect(mockSubscribeToLive).not.toHaveBeenCalled();
    expect(device.setAvailable).not.toHaveBeenCalled();
  });

  test('is marked available when real time is back after 20 hours', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(20 * HOUR);
    expect(device.setAvailable).not.toHaveBeenCalled();

    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    await jest.advanceTimersByTimeAsync(HOUR + 1000);

    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
    expect(device.setAvailable).toHaveBeenCalledTimes(1);
  });

  test('stays unavailable when real time is back only after the 24 hours', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new WattyDeviceClass();
    await device.onInit();
    await jest.advanceTimersByTimeAsync(30 * HOUR);

    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
    await jest.advanceTimersByTimeAsync(5 * HOUR);

    expect(mockSubscribeToLive).not.toHaveBeenCalled();
    expect(device.setAvailable).not.toHaveBeenCalled();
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
      'Real time consumption is not enabled for this home.',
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

    // The watchdog is 10 minutes
    await jest.advanceTimersByTimeAsync(11 * 60 * 1000);

    expect(device.setAvailable).toHaveBeenCalledTimes(1);
    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);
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
});
