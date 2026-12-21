import { Device, FlowCardTriggerDevice } from 'homey';
import moment from 'moment-timezone';
import { Subscription } from 'zen-observable-ts';
import _ from 'lodash';
import { LiveMeasurement, TibberApi } from '../../lib/tibber-api';
import { noticeError } from '../../lib/newrelic-transaction';
import { randomBetweenRange } from '../../lib/helpers';
import {
  LIVE_CHECK_GIVE_UP_MS,
  isHomeAccessError,
  nextLiveCheckDelayMs,
  spreadLiveCheckDelayMs,
} from '../../lib/live-check-backoff';

// How long a production value is used for a reading with a power of 0
const PRODUCTION_MEMORY_MS = 60 * 1000;

class WattyDevice extends Device {
  #api!: TibberApi;
  #deviceId!: string;
  #throttle!: number;
  #lastProduction?: { watts: number; seenAt: moment.Moment };
  #prevUpdate?: moment.Moment;
  #prevPower?: number;
  #prevCurrentL1?: number;
  #prevCurrentL2?: number;
  #prevCurrentL3?: number;
  #prevConsumption!: number;
  #prevCost?: number;
  #wsSubscription!: Subscription;
  #resubscribeDebounce!: _.DebouncedFunc<() => void>;
  #resubscribeMaxWaitMilliseconds!: number;
  #failingSince: moment.Moment | null = null;
  #checksScheduled = 0;
  #destroyed = false;
  #powerChangedTrigger!: FlowCardTriggerDevice;
  #consumptionChangedTrigger!: FlowCardTriggerDevice;
  #costChangedTrigger!: FlowCardTriggerDevice;
  #currentL1ChangedTrigger!: FlowCardTriggerDevice;
  #currentL2ChangedTrigger!: FlowCardTriggerDevice;
  #currentL3ChangedTrigger!: FlowCardTriggerDevice;
  #dailyConsumptionReportTrigger!: FlowCardTriggerDevice;

  async onInit() {
    const { id, t: token } = this.getData();

    this.#api = new TibberApi(this.log, this.homey.settings, id, token);
    this.#deviceId = id;
    this.#throttle = this.getSetting('pulse_throttle') || 30;

    this.#powerChangedTrigger = this.homey.flow.getDeviceTriggerCard(
      'watty_power_changed',
    );

    this.#consumptionChangedTrigger = this.homey.flow.getDeviceTriggerCard(
      'watty_consumption_changed',
    );

    this.#costChangedTrigger =
      this.homey.flow.getDeviceTriggerCard('watty_cost_changed');

    this.#currentL1ChangedTrigger =
      this.homey.flow.getDeviceTriggerCard('current.L1_changed');

    this.#currentL2ChangedTrigger =
      this.homey.flow.getDeviceTriggerCard('current.L2_changed');

    this.#currentL3ChangedTrigger =
      this.homey.flow.getDeviceTriggerCard('current.L3_changed');

    this.#dailyConsumptionReportTrigger = this.homey.flow.getDeviceTriggerCard(
      'watty_daily_consumption_report',
    );

    this.log(
      `Tibber Watty device ${this.getName()} has been initialized (throttle: ${
        this.#throttle
      })`,
    );

    const jitterSeconds = randomBetweenRange(0, 10);
    const delaySeconds = 10 * 60;
    this.#resubscribeMaxWaitMilliseconds =
      (jitterSeconds + delaySeconds) * 1000;

    // Resubscribe if no data for delay + jitter
    this.#resetResubscribeDebounce(this.#resubscribeMaxWaitMilliseconds);
    await this.#subscribeToLive();
  }

  #resetResubscribeDebounce(waitMs: number) {
    this.#resubscribeDebounce?.cancel();
    this.#resubscribeDebounce = _.debounce(
      this.#subscribeToLive.bind(this),
      waitMs,
    );
  }

  async onSettings({
    newSettings,
    changedKeys,
  }: {
    oldSettings: { [key: string]: string };
    newSettings: { [key: string]: string };
    changedKeys: string[];
  }) {
    if (changedKeys.includes('pulse_throttle')) {
      this.log('Updated throttle value: ', newSettings.pulse_throttle);
      this.#throttle = Number(newSettings.pulse_throttle) || 30;
    }
  }

  // Real time consumption off, home not found and a refused token share one
  // schedule: check again after 1, 2, 4, 8 and 16 hours, then every 24 hours,
  // and stop 30 days after the first failure. Each wait gets up to 10% added
  // at random, so devices do not all check at once. A check that works clears
  // it.
  #backOff(cause: string) {
    if (this.#destroyed) return;

    if (this.#failingSince === null) {
      this.#failingSince = moment();
      this.#checksScheduled = 0;
    }

    const failingMs = moment().diff(this.#failingSince);
    if (failingMs >= LIVE_CHECK_GIVE_UP_MS) {
      this.log(`${cause}. Failing for 30 days. Stopping checks.`);
      this.#resubscribeDebounce.cancel();
      return;
    }

    const delayMs = spreadLiveCheckDelayMs(
      nextLiveCheckDelayMs(this.#checksScheduled),
    );
    this.#checksScheduled += 1;
    this.log(
      `${cause}. Will check again in ${(delayMs / (60 * 60 * 1000)).toFixed(
        2,
      )} hours.`,
    );
    this.#resetResubscribeDebounce(delayMs);
    this.#resubscribeDebounce();
  }

  async #subscribeToLive() {
    if (this.#destroyed) return;
    this.#resubscribeDebounce();

    if (typeof this.#wsSubscription?.unsubscribe === 'function') {
      try {
        this.log(
          `No data received in ${
            this.#resubscribeMaxWaitMilliseconds / 1000
          } seconds; Unsubscribing from previous connection`,
        );
        this.#wsSubscription.unsubscribe();
      } catch (e) {
        this.log('Error unsubscribing from previous connection', e);
      }
    }

    let websocketSubscriptionUrl = '';
    try {
      const { viewer } = await this.#api.getHomeFeatures(this);
      // The device may have been deleted while the request was in flight
      if (this.#destroyed) return;
      websocketSubscriptionUrl = viewer.websocketSubscriptionUrl;

      if (viewer?.home?.features?.realTimeConsumptionEnabled === false) {
        this.#backOff(
          `Home with id ${
            this.#deviceId
          } does not have real time consumption enabled`,
        );
        await this.setUnavailable(
          'Real time consumption is not enabled for this home. Turn it on and restart the Tibber app on Homey. The device stops checking after 30 days.',
        );
        return;
      }

      if (this.#failingSince !== null) {
        this.#failingSince = null;
        this.#checksScheduled = 0;
        this.#resetResubscribeDebounce(this.#resubscribeMaxWaitMilliseconds);
        this.#resubscribeDebounce();
      }

      // An earlier check may have marked the device unavailable: real time
      // consumption was off, the home was not found or the token was invalid
      // (the last two are set in getHomeFeatures). Nothing else marks it
      // available again.
      await this.setAvailable().catch((e: unknown) =>
        this.log('Error marking device available', e),
      );
    } catch (e) {
      this.log('Error fetching home features', e);
      // getHomeFeatures has marked the device unavailable for these two
      if (isHomeAccessError(e))
        this.#backOff('Home not found or access token refused');

      return;
    }

    // The device may have been deleted while it was being marked available
    if (this.#destroyed) return;

    this.log('Subscribing to live data for homeId', this.#deviceId);

    this.#wsSubscription = this.#api
      .subscribeToLive(websocketSubscriptionUrl)
      .subscribe(
        (result) => this.subscribeCallback(result),
        (error) => {
          noticeError(error);
          this.log('Subscription error occurred', error);
          // When server shuts down we end up here with message text "Unexpected server response: 503"
          const delay = randomBetweenRange(5, 120);
          this.log(`Resubscribe after ${delay} seconds`);
          this.#resubscribeDebounce.cancel();
          this.homey.setTimeout(() => this.#subscribeToLive(), delay * 1000);
        },
        () => this.log('Subscription ended with no error'),
      );
  }

  async subscribeCallback(result: LiveMeasurement) {
    this.#resubscribeDebounce();

    // Athom does not allow Web APIs on Homey Cloud, so skip the emit there
    // (https://apps.developer.homey.app/advanced/web-api). The try/catch
    // covers transient delivery failures on local platforms and synchronous
    // throws from `this.homey.api` if the device is being torn down.
    if (this.homey.platform !== 'cloud') {
      try {
        this.homey.api
          .realtime('data-update-event', {
            driverId: 'pulse',
            deviceId: this.getData().id,
            liveMeasurement: result.data?.liveMeasurement,
          })
          .catch((e: unknown) => this.log('Failed to emit realtime event', e));
      } catch (e) {
        this.log('Could not emit realtime event (device destroyed?)', e);
        return;
      }
    }

    const power = result.data?.liveMeasurement?.power;
    const powerProduction = result.data?.liveMeasurement?.powerProduction;

    // Production can be reported less often than power. Keep the last value
    // reported, 0 included, even from a reading the throttle drops, so that a
    // power of 0 is not shown as 0 while the home is producing.
    if (powerProduction !== null && powerProduction !== undefined)
      this.#lastProduction = { watts: powerProduction, seenAt: moment() };

    if (
      this.#prevUpdate &&
      moment().diff(this.#prevUpdate, 'seconds') < this.#throttle
    )
      return;

    this.#prevUpdate = moment();

    // A reading with no power value updates nothing. A power of 0 is minus the
    // last production value if it was seen within the last 60 seconds, else 0.
    const production =
      this.#lastProduction &&
      moment().diff(this.#lastProduction.seenAt) <= PRODUCTION_MEMORY_MS
        ? this.#lastProduction.watts
        : 0;
    const measurePower = Number.isFinite(power)
      ? power || (production ? -production : 0)
      : undefined;
    if (measurePower !== undefined) {
      this.log(`Set 'measure_power' capability to`, measurePower);
      this.setCapabilityValue('measure_power', measurePower)
        .catch(console.error)
        .finally(() => {
          if (measurePower !== this.#prevPower) {
            this.#prevPower = measurePower;
            this.log(`Trigger power changed`, measurePower);
            this.#powerChangedTrigger
              .trigger(this, { power: measurePower })
              .catch(console.error);
          }
        });
    } else {
      this.log(`Skip 'measure_power': no power value in the reading`);
    }

    const currentL1 = result.data?.liveMeasurement?.currentL1;
    const currentL2 = result.data?.liveMeasurement?.currentL2;
    const currentL3 = result.data?.liveMeasurement?.currentL3;

    this.log(
      `Latest current values [L1: ${currentL1}, L2: ${currentL2}, L3: ${currentL3}]`,
    );

    if (currentL1 !== undefined && currentL1 !== null) {
      this.setCapabilityValue('measure_current.L1', currentL1)
        .catch(console.error)
        .finally(() => {
          this.log("Set 'measure_current.L1' capability to", currentL1);
          if (currentL1 !== this.#prevCurrentL1) {
            this.#prevCurrentL1 = currentL1!;
            this.log(`Trigger current L1 changed`, currentL1);
            this.#currentL1ChangedTrigger
              .trigger(this, { currentL1 })
              .catch(console.error);
          }
        });
    }

    if (currentL2 !== undefined && currentL2 !== null) {
      this.setCapabilityValue('measure_current.L2', currentL2)
        .catch(console.error)
        .finally(() => {
          this.log("Set 'measure_current.L2' capability to", currentL2);
          if (currentL2 !== this.#prevCurrentL2) {
            this.#prevCurrentL2 = currentL2!;
            this.log(`Trigger current L2 changed`, currentL2);
            this.#currentL2ChangedTrigger
              .trigger(this, { currentL2 })
              .catch(console.error);
          }
        });
    }

    if (currentL3 !== undefined && currentL3 !== null) {
      this.setCapabilityValue('measure_current.L3', currentL3)
        .catch(console.error)
        .finally(() => {
          this.log("Set 'measure_current.L3' capability to", currentL3);
          if (currentL3 !== this.#prevCurrentL3) {
            this.#prevCurrentL3 = currentL3!;
            this.log(`Trigger current L3 changed`, currentL3);
            this.#currentL3ChangedTrigger
              .trigger(this, { currentL3 })
              .catch(console.error);
          }
        });
    }

    const consumption = result.data?.liveMeasurement?.accumulatedConsumption;
    if (consumption !== undefined && consumption !== null) {
      const fixedConsumption = Number(consumption.toFixed(2));
      if (fixedConsumption !== this.#prevConsumption) {
        if (fixedConsumption < this.#prevConsumption) {
          // consumption has been reset
          this.log('Triggering daily consumption report');
          this.#dailyConsumptionReportTrigger
            .trigger(this, {
              consumption: this.#prevConsumption,
              cost: this.#prevCost,
            })
            .catch(console.error);
        }

        this.#prevConsumption = fixedConsumption;
        this.setCapabilityValue('meter_power', fixedConsumption)
          .catch(console.error)
          .finally(() => {
            this.#consumptionChangedTrigger
              .trigger(this, { consumption: fixedConsumption })
              .catch(console.error);
          });
      }
    }

    const cost = result.data?.liveMeasurement?.accumulatedCost;
    if (cost !== undefined && cost !== null) {
      const fixedCost = Number(cost.toFixed(2));
      if (fixedCost !== this.#prevCost) {
        this.#prevCost = fixedCost;
        this.setCapabilityValue('accumulatedCost', fixedCost)
          .catch(console.error)
          .finally(() => {
            this.#costChangedTrigger
              .trigger(this, { cost: fixedCost })
              .catch(console.error);
          });
      }
    }

    const lastMeterConsumption =
      result.data?.liveMeasurement?.lastMeterConsumption;
    if (typeof lastMeterConsumption === 'number') {
      if (this.hasCapability('meter_power.imported') !== true)
        await this.addCapability('meter_power.imported').catch(console.error);

      const fixedLastMeterConsumption = Number(lastMeterConsumption.toFixed(2));
      this.setCapabilityValue(
        'meter_power.imported',
        fixedLastMeterConsumption,
      ).catch(console.error);
    }

    const lastMeterProduction =
      result.data?.liveMeasurement?.lastMeterProduction;
    if (typeof lastMeterProduction === 'number') {
      if (this.hasCapability('meter_power.exported') !== true)
        await this.addCapability('meter_power.exported').catch(console.error);

      const fixedLastMeterProduction = Number(lastMeterProduction.toFixed(2));
      this.setCapabilityValue(
        'meter_power.exported',
        fixedLastMeterProduction,
      ).catch(console.error);
    }
  }

  onDeleted() {
    this.destroy();
  }

  async onUninit() {
    this.destroy();
  }

  destroy() {
    this.#destroyed = true;
    // Cancel even if the device never subscribed: while real time is off the
    // debounce is what keeps checking
    this.#resubscribeDebounce?.cancel();
    if (typeof this.#wsSubscription?.unsubscribe === 'function') {
      try {
        this.log('Unsubscribing from previous connection');
        this.#wsSubscription.unsubscribe();
      } catch (e) {
        this.log('Error unsubscribing from previous connection', e);
      }
    }
  }
}

module.exports = WattyDevice;
