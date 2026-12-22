import type ManagerSettings from 'homey/manager/settings';

jest.mock('homey', () => ({ Device: class {}, env: {} }), { virtual: true });

jest.mock('./newrelic-transaction', () => ({
  startTransaction: (_n: string, _g: string, fn: () => unknown) => fn(),
  startSegment: (_n: string, _r: boolean, fn: () => unknown) => fn(),
  noticeError: jest.fn(),
  getUserAgent: () => 'test-agent',
}));

// eslint-disable-next-line import/first
import { TibberApi } from './tibber-api';

describe('TibberApi', () => {
  test('does not log credentials', () => {
    const credential = 'secret-credential-value-123';
    const log = jest.fn();

    // eslint-disable-next-line no-new
    new TibberApi(log, {} as ManagerSettings, 'home-1', credential);

    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(credential);
  });
});
