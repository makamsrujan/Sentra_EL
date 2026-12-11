import { describe, expect, it } from 'vitest';
import {
  BatteryWarningTracker,
  lipoVoltageToPercent,
  resolveBatteryStatus,
} from '../src/utils/batteryMonitor';
import type { DeviceLiveState } from '../src/types/deviceProtocol';
import { DEFAULT_DEVICE_RUNTIME_CONFIG } from '../src/utils/sensorFusion';

function makeDevice(overrides: Partial<DeviceLiveState> = {}): DeviceLiveState {
  return {
    deviceId: 'ESP32-S3-SENTRA-001',
    name: 'SENTRA Headband',
    firmwareVersion: '1.2.0',
    sourceMode: 'hardware',
    connected: true,
    lastHeartbeatAt: Date.now(),
    lastTelemetryAt: Date.now(),
    lastSequence: 1,
    uptimeMs: 5000,
    batteryPercent: null,
    batteryVoltageV: null,
    batteryCharging: false,
    earphoneConnected: null,
    audioVolume: null,
    sensors: {
      forwardDistanceCm: 120,
      downwardDistanceMm: null,
      headPitchDeg: 0,
      imu: null,
      vl53l5cx: null,
    },
    sensorHealth: {
      forwardToF: 'valid',
      downwardToF: 'unavailable',
      imu: 'valid',
      imuCalibrated: true,
      camera: 'valid',
      vl53l5cx: 'unavailable',
      wm8960: 'unavailable',
    },
    diagnostics: null,
    capabilities: {
      camera: true,
      forwardToF: true,
      downwardToF: false,
      imu: true,
      audioOutput: false,
    },
    runtimeConfig: DEFAULT_DEVICE_RUNTIME_CONFIG,
    frameAvailable: false,
    frameSequence: null,
    frameTimestamp: null,
    frameAgeMs: null,
    frameStale: true,
    frameFormat: null,
    pendingActionsCount: 0,
    ...overrides,
  };
}

describe('Battery Monitor & Power-Bank Warning Logic', () => {
  it('resolves explicit wearable batteryPercent and detects low/critical states', () => {
    const healthy = resolveBatteryStatus(makeDevice({ batteryPercent: 84 }));
    expect(healthy.source).toBe('wearable_percent');
    expect(healthy.percent).toBe(84);
    expect(healthy.alertLevel).toBe('normal');
    expect(healthy.label).toBe('84%');

    const low = resolveBatteryStatus(makeDevice({ batteryPercent: 18 }));
    expect(low.alertLevel).toBe('low');

    const crit = resolveBatteryStatus(makeDevice({ batteryPercent: 8 }));
    expect(crit.alertLevel).toBe('critical');

    const charging = resolveBatteryStatus(makeDevice({ batteryPercent: 8, batteryCharging: true }));
    expect(charging.alertLevel).toBe('charging');
  });

  it('derives percentage from 1S LiPo ADC voltage and flags low 5V USB rail droop', () => {
    expect(lipoVoltageToPercent(4.2)).toBe(100);
    expect(lipoVoltageToPercent(3.3)).toBe(0);
    expect(lipoVoltageToPercent(4.96)).toBeNull();

    const lipo = resolveBatteryStatus(makeDevice({ batteryVoltageV: 3.75 }));
    expect(lipo.source).toBe('wearable_lipo_adc');
    expect(lipo.percent).toBe(50);
    expect(lipo.label).toBe('50%');

    const usbLow = resolveBatteryStatus(makeDevice({ batteryVoltageV: 4.55 }));
    expect(usbLow.source).toBe('wearable_usb_5v');
    expect(usbLow.percent).toBeNull();
    expect(usbLow.alertLevel).toBe('low');
    expect(usbLow.label).toBe('4.55V');
  });

  it('falls back to browser/device battery only when wearable has no battery reading, and never fabricates unavailable readings', () => {
    const fallback = resolveBatteryStatus(makeDevice(), {
      supported: true,
      levelPercent: 15,
      charging: false,
    });
    expect(fallback.source).toBe('device_browser');
    expect(fallback.percent).toBe(15);
    expect(fallback.alertLevel).toBe('low');

    const unavailable = resolveBatteryStatus(null, {
      supported: false,
      levelPercent: null,
      charging: null,
    });
    expect(unavailable.source).toBe('unavailable');
    expect(unavailable.percent).toBeNull();
    expect(unavailable.label).toBe('—');
  });

  it('latches low and critical battery warnings without spamming and resets on recharge', () => {
    const tracker = new BatteryWarningTracker();

    const lowStatus = resolveBatteryStatus(makeDevice({ batteryPercent: 18 }));
    const w1 = tracker.evaluateWarning(lowStatus);
    expect(w1.shouldWarn).toBe(true);
    expect(w1.severity).toBe('low');

    // Repeated low reading does NOT re-warn
    expect(tracker.evaluateWarning(lowStatus).shouldWarn).toBe(false);

    // Dropping to critical fires critical warning once
    const critStatus = resolveBatteryStatus(makeDevice({ batteryPercent: 9 }));
    const w2 = tracker.evaluateWarning(critStatus);
    expect(w2.shouldWarn).toBe(true);
    expect(w2.severity).toBe('critical');
    expect(tracker.evaluateWarning(critStatus).shouldWarn).toBe(false);

    // Charging resets latch; subsequent discharge to low warns again
    const chargingStatus = resolveBatteryStatus(makeDevice({ batteryPercent: 12, batteryCharging: true }));
    expect(tracker.evaluateWarning(chargingStatus).shouldWarn).toBe(false);
    expect(tracker.evaluateWarning(lowStatus).shouldWarn).toBe(true);
  });
});
