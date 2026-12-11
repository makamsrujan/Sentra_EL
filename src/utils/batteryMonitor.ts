import type { DeviceLiveState } from '../types/deviceProtocol';

export type BatterySource =
  | 'wearable_percent'
  | 'wearable_lipo_adc'
  | 'wearable_usb_5v'
  | 'device_browser'
  | 'unavailable';

export type BatteryAlertLevel = 'normal' | 'charging' | 'low' | 'critical' | 'unavailable';

export interface BrowserBatterySnapshot {
  supported: boolean;
  levelPercent: number | null;
  charging: boolean | null;
}

export interface BatteryStatusSummary {
  source: BatterySource;
  percent: number | null;
  voltageV: number | null;
  charging: boolean;
  alertLevel: BatteryAlertLevel;
  label: string;
  detail: string;
}

export const LOW_BATTERY_PERCENT = 20;
export const CRITICAL_BATTERY_PERCENT = 10;
export const LOW_USB_VOLTAGE_V = 4.65;

/**
 * Converts a 1S LiPo cell voltage (3.30 V empty .. 4.20 V full) to percentage.
 * Returns null if the voltage is outside a 1S LiPo range (e.g. regulated 5V USB rail).
 */
export function lipoVoltageToPercent(voltageV: number): number | null {
  if (!Number.isFinite(voltageV) || voltageV < 2.8 || voltageV > 4.35) {
    return null;
  }
  const pct = ((voltageV - 3.3) / (4.2 - 3.3)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export function resolveBatteryStatus(
  device: DeviceLiveState | null,
  browserBattery?: BrowserBatterySnapshot | null
): BatteryStatusSummary {
  const connected = Boolean(device?.connected);

  if (connected && device) {
    const charging = Boolean(device.batteryCharging);
    const voltageV =
      typeof device.batteryVoltageV === 'number' && Number.isFinite(device.batteryVoltageV)
        ? device.batteryVoltageV
        : null;

    if (typeof device.batteryPercent === 'number' && Number.isFinite(device.batteryPercent)) {
      const pct = Math.max(0, Math.min(100, Math.round(device.batteryPercent)));
      const alertLevel: BatteryAlertLevel = charging
        ? 'charging'
        : pct <= CRITICAL_BATTERY_PERCENT
        ? 'critical'
        : pct <= LOW_BATTERY_PERCENT
        ? 'low'
        : 'normal';
      return {
        source: 'wearable_percent',
        percent: pct,
        voltageV,
        charging,
        alertLevel,
        label: `${pct}%`,
        detail:
          voltageV !== null
            ? `Wearable battery ${pct}% (${voltageV.toFixed(2)} V)`
            : `Wearable battery ${pct}%`,
      };
    }

    if (voltageV !== null) {
      const lipoPct = lipoVoltageToPercent(voltageV);
      if (lipoPct !== null) {
        const alertLevel: BatteryAlertLevel = charging
          ? 'charging'
          : lipoPct <= CRITICAL_BATTERY_PERCENT
          ? 'critical'
          : lipoPct <= LOW_BATTERY_PERCENT
          ? 'low'
          : 'normal';
        return {
          source: 'wearable_lipo_adc',
          percent: lipoPct,
          voltageV,
          charging,
          alertLevel,
          label: `${lipoPct}%`,
          detail: `Wearable LiPo ${lipoPct}% (${voltageV.toFixed(2)} V via ADC1)`,
        };
      }

      const lowUsb = !charging && voltageV < LOW_USB_VOLTAGE_V;
      return {
        source: 'wearable_usb_5v',
        percent: null,
        voltageV,
        charging,
        alertLevel: charging ? 'charging' : lowUsb ? 'low' : 'normal',
        label: `${voltageV.toFixed(2)}V`,
        detail: lowUsb
          ? `Power bank USB voltage low (${voltageV.toFixed(2)} V)`
          : `Power bank USB rail (${voltageV.toFixed(2)} V)`,
      };
    }
  }

  if (
    browserBattery?.supported &&
    browserBattery.levelPercent !== null &&
    Number.isFinite(browserBattery.levelPercent)
  ) {
    const pct = Math.max(0, Math.min(100, Math.round(browserBattery.levelPercent)));
    const charging = Boolean(browserBattery.charging);
    const alertLevel: BatteryAlertLevel = charging
      ? 'charging'
      : pct <= CRITICAL_BATTERY_PERCENT
      ? 'critical'
      : pct <= LOW_BATTERY_PERCENT
      ? 'low'
      : 'normal';
    return {
      source: 'device_browser',
      percent: pct,
      voltageV: null,
      charging,
      alertLevel,
      label: `${pct}%`,
      detail: charging ? `Device battery ${pct}% (charging)` : `Device battery ${pct}%`,
    };
  }

  return {
    source: 'unavailable',
    percent: null,
    voltageV: null,
    charging: false,
    alertLevel: 'unavailable',
    label: '—',
    detail: connected ? '5000mAh USB Bank (No Fuel Gauge)' : 'Battery telemetry unavailable',
  };
}

export class BatteryWarningTracker {
  private warnedLow = false;
  private warnedCritical = false;

  public evaluateWarning(summary: BatteryStatusSummary): {
    shouldWarn: boolean;
    severity: 'low' | 'critical' | null;
    message: string | null;
  } {
    if (
      summary.alertLevel === 'charging' ||
      summary.alertLevel === 'unavailable' ||
      summary.alertLevel === 'normal'
    ) {
      if (
        summary.charging ||
        (summary.percent !== null && summary.percent >= LOW_BATTERY_PERCENT + 5) ||
        (summary.source === 'wearable_usb_5v' &&
          summary.voltageV !== null &&
          summary.voltageV >= LOW_USB_VOLTAGE_V + 0.1)
      ) {
        this.warnedLow = false;
        this.warnedCritical = false;
      }
      return { shouldWarn: false, severity: null, message: null };
    }

    const targetLabel =
      summary.source === 'device_browser' ? 'Device battery' : 'Wearable power bank';

    if (summary.alertLevel === 'critical') {
      if (!this.warnedCritical) {
        this.warnedCritical = true;
        this.warnedLow = true;
        const pctText = summary.percent !== null ? `${summary.percent} percent` : 'critical level';
        return {
          shouldWarn: true,
          severity: 'critical',
          message: `Critical battery warning: ${targetLabel} is at ${pctText}. Connect a charger immediately.`,
        };
      }
      return { shouldWarn: false, severity: null, message: null };
    }

    if (summary.alertLevel === 'low' && !this.warnedLow) {
      this.warnedLow = true;
      const pctText =
        summary.percent !== null
          ? `${summary.percent} percent`
          : summary.voltageV !== null
          ? `${summary.voltageV.toFixed(2)} volts`
          : 'low level';
      return {
        shouldWarn: true,
        severity: 'low',
        message: `Low battery warning: ${targetLabel} is at ${pctText}. Please recharge soon.`,
      };
    }

    return { shouldWarn: false, severity: null, message: null };
  }

  public reset(): void {
    this.warnedLow = false;
    this.warnedCritical = false;
  }
}
