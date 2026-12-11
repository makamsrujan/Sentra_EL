/**
 * Fail-safe degradation manager for SENTRA.
 *
 * Monitors:
 * - Wi-Fi / network connectivity
 * - Forward ToF / IMU sensor health
 * - Camera stream availability / freshness
 * - Gemini Live session availability
 *
 * Announces degraded functionality, suspends unsafe directional navigation,
 * and preserves local proximity warnings whenever connection and audio output
 * remain available.
 */

import type { SensorFusionSummary } from '../types/deviceProtocol';

export type FailSafeFaultType =
  | 'wifi_disconnected'
  | 'sensor_failure'
  | 'camera_failure'
  | 'gemini_disconnected';

export interface FailSafeInput {
  networkOnline: boolean;
  deviceConnected: boolean;
  fusion: SensorFusionSummary;
  geminiSessionConnected: boolean;
  audioOutputAvailable: boolean;
  requireWearableSensors?: boolean;
}

export interface FailSafeEvaluation {
  degraded: boolean;
  activeFaults: FailSafeFaultType[];
  suspendNavigation: boolean;
  localProximityWarningsAvailable: boolean;
  announcement: string | null;
}

export class FailSafeManager {
  private lastAnnouncedFaultSignature = '';
  private lastAnnouncedAt = 0;
  private announceCooldownMs: number;

  constructor(announceCooldownMs = 15000) {
    this.announceCooldownMs = announceCooldownMs;
  }

  public evaluate(input: FailSafeInput, now = Date.now()): FailSafeEvaluation {
    const faults: FailSafeFaultType[] = [];
    const requireSensors = input.requireWearableSensors !== false;

    if (!input.networkOnline) {
      faults.push('wifi_disconnected');
    }

    if (
      requireSensors &&
      (!input.deviceConnected ||
        input.fusion.forwardStatus === 'unavailable' ||
        input.fusion.forwardStatus === 'invalid' ||
        input.fusion.forwardStatus === 'stale')
    ) {
      faults.push('sensor_failure');
    }

    if (input.fusion.cameraStatus !== 'valid') {
      faults.push('camera_failure');
    }

    if (!input.geminiSessionConnected) {
      faults.push('gemini_disconnected');
    }

    const degraded = faults.length > 0;

    // Unsafe navigation must be suspended if network, camera, or sensors fail.
    // Gemini disconnection also suspends AI-guided directional navigation, while
    // preserving local proximity warnings.
    const suspendNavigation =
      faults.includes('wifi_disconnected') ||
      faults.includes('camera_failure') ||
      faults.includes('sensor_failure') ||
      faults.includes('gemini_disconnected');

    // Local proximity warnings remain available whenever the device sensor stream
    // and audio output are available, even if Gemini or camera fails.
    const localProximityWarningsAvailable =
      input.deviceConnected &&
      input.fusion.forwardStatus === 'valid' &&
      input.audioOutputAvailable;

    let announcement: string | null = null;
    if (degraded) {
      const signature = faults.join(',');
      const shouldAnnounce =
        signature !== this.lastAnnouncedFaultSignature ||
        now - this.lastAnnouncedAt >= this.announceCooldownMs;

      if (shouldAnnounce) {
        this.lastAnnouncedFaultSignature = signature;
        this.lastAnnouncedAt = now;
        announcement = this.buildAnnouncement(faults, localProximityWarningsAvailable);
      }
    } else {
      this.lastAnnouncedFaultSignature = '';
    }

    return {
      degraded,
      activeFaults: faults,
      suspendNavigation,
      localProximityWarningsAvailable,
      announcement,
    };
  }

  public reset(): void {
    this.lastAnnouncedFaultSignature = '';
    this.lastAnnouncedAt = 0;
  }

  private buildAnnouncement(
    faults: FailSafeFaultType[],
    localProximityAvailable: boolean
  ): string {
    const parts: string[] = [];
    if (faults.includes('wifi_disconnected')) {
      parts.push('Network connection lost');
    }
    if (faults.includes('camera_failure')) {
      parts.push('camera feed unavailable');
    }
    if (faults.includes('sensor_failure')) {
      parts.push('distance sensor unavailable');
    }
    if (faults.includes('gemini_disconnected')) {
      parts.push('assistant session interrupted');
    }
    const suffix = localProximityAvailable
      ? 'Navigation paused. Local proximity warnings remain active.'
      : 'Navigation paused. Please proceed with caution.';
    return `Degraded mode: ${parts.join(', ')}. ${suffix}`;
  }
}
