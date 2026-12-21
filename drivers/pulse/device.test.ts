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

// Minimal Homey Device stand-in — only the surface PulseDevice touches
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
  getName = () => 'Test Pulse';
  getSetting = (_key: string) => null;
  setUnavailable = jest.fn().mockResolvedValue(undefined);
  setAvailable = jest.fn().mockResolvedValue(undefined);
  setCapabilityValue = jest.fn().mockResolvedValue(undefined);
  hasCapability = () => false;
  addCapability = jest.fn().mockResolvedValue(undefined);
}

// Patch Device before requiring the module
jest.mock('homey', () => ({ Device: FakeDevice, env: {} }), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PulseDeviceModule = require('./device');

const PulseDevice: new () => FakeDevice & { onInit(): Promise<void> } =
  PulseDeviceModule;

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

describe('PulseDevice realTimeConsumptionEnabled=false handling', () => {
  // Math.random spreads each wait, so these specs fix it at 0, which adds
  // nothing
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

  test('marks device unavailable but retries after 1 hour when flag is false', async () => {
    mockGetHomeFeatures.mockResolvedValue(homeResponse(false));

    const device = new PulseDevice();
    await device.onInit();

    expect(device.setUnavailable).toHaveBeenCalledWith(
      'Real time consumption is not enabled for this home. Turn it on and restart the Tibber app on Homey. The device stops checking after 30 days.',
    );
    expect(mockSubscribeToLive).not.toHaveBeenCalled();
    const callsAfterInit = mockGetHomeFeatures.mock.calls.length;

    // 1-hour debounce fires → another getHomeFeatures call
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000 + 100);

    expect(mockGetHomeFeatures.mock.calls.length).toBeGreaterThan(
      callsAfterInit,
    );
  });

  test('checks after 1, 2, 4, 8 and 16 hours, then daily, and stops 30 days after the first failure', async () => {
    const HOUR = 60 * 60 * 1000;
    const start = Date.now();
    const checkedAtHours: number[] = [];
    mockGetHomeFeatures.mockImplementation(async () => {
      checkedAtHours.push(Math.round((Date.now() - start) / HOUR));
      return homeResponse(false);
    });

    const device = new PulseDevice();
    await device.onInit();

    await jest.advanceTimersByTimeAsync(40 * 24 * HOUR);

    // The first check fails at 0 hours. The check that finds 30 days or more
    // gone since then is the last one: 5 checks with growing waits, then 29
    // daily ones, 34 after the first.
    expect(checkedAtHours).toHaveLength(35);
    expect(checkedAtHours.slice(0, 8)).toEqual([0, 1, 3, 7, 15, 31, 55, 79]);
    expect(checkedAtHours[34]).toBe(31 + 29 * 24);
    expect(mockSubscribeToLive).not.toHaveBeenCalled();
  });

  test('reconnects and restores normal debounce interval when flag recovers', async () => {
    // First check: false. All subsequent: true.
    mockGetHomeFeatures
      .mockResolvedValueOnce(homeResponse(false))
      .mockResolvedValue(homeResponse(true));

    const device = new PulseDevice();
    await device.onInit();

    expect(mockSubscribeToLive).not.toHaveBeenCalled();

    // 1-hour retry fires, flag is now true → should subscribe
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000 + 100);
    expect(mockSubscribeToLive).toHaveBeenCalledTimes(1);

    const callsAfterRecovery = mockGetHomeFeatures.mock.calls.length;

    // Normal watchdog is ~10 min; advancing 15 min should fire it
    await jest.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(mockGetHomeFeatures.mock.calls.length).toBeGreaterThan(
      callsAfterRecovery,
    );
  });
});

describe('PulseDevice cost', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockSubscribeToLive.mockReturnValue(fakeSubscription());
    mockGetHomeFeatures.mockResolvedValue(homeResponse(true));
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  test('a reading without cost sets no cost', async () => {
    const device = new PulseDevice() as FakeDevice & {
      onInit(): Promise<void>;
      subscribeCallback(result: unknown): Promise<void>;
    };
    await device.onInit();

    await device.subscribeCallback({
      data: { liveMeasurement: { power: 100, accumulatedConsumption: 1.5 } },
    });

    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'measure_power',
      100,
    );
    expect(device.setCapabilityValue).not.toHaveBeenCalledWith(
      'accumulatedCost',
      expect.anything(),
    );
  });

  test('a reading with cost sets it', async () => {
    const device = new PulseDevice() as FakeDevice & {
      onInit(): Promise<void>;
      subscribeCallback(result: unknown): Promise<void>;
    };
    await device.onInit();

    await device.subscribeCallback({
      data: { liveMeasurement: { power: 100, accumulatedCost: 12.345 } },
    });

    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'accumulatedCost',
      12.35,
    );
  });

  test('imported and exported meter values update when the cost is unchanged', async () => {
    const device = new PulseDevice() as FakeDevice & {
      onInit(): Promise<void>;
      subscribeCallback(result: unknown): Promise<void>;
    };
    await device.onInit();

    await device.subscribeCallback({
      data: {
        liveMeasurement: {
          power: 100,
          accumulatedCost: 12.345,
          lastMeterConsumption: 1000.1,
          lastMeterProduction: 50.1,
        },
      },
    });
    await jest.advanceTimersByTimeAsync(31 * 1000);
    await device.subscribeCallback({
      data: {
        liveMeasurement: {
          power: 100,
          accumulatedCost: 12.345,
          lastMeterConsumption: 1000.2,
          lastMeterProduction: 50.2,
        },
      },
    });

    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'meter_power.imported',
      1000.2,
    );
    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'meter_power.exported',
      50.2,
    );
  });

  test('a reading with null total consumption does not throw and still sets power', async () => {
    const device = new PulseDevice() as FakeDevice & {
      onInit(): Promise<void>;
      subscribeCallback(result: unknown): Promise<void>;
    };
    await device.onInit();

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

    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'measure_power',
      100,
    );
    expect(device.setCapabilityValue).toHaveBeenCalledWith(
      'meter_power.imported',
      7,
    );
    expect(device.setCapabilityValue).not.toHaveBeenCalledWith(
      'meter_power',
      expect.anything(),
    );
  });
});
