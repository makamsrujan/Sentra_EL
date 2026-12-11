/**
 * Research instrumentation and CSV export logger for SENTRA.
 *
 * Records factual runtime telemetry for experimental analysis:
 * - sensorTimestampMs
 * - cameraFrameAgeMs
 * - hazardDetectionLatencyMs
 * - audioWarningLatencyMs
 * - falseAlert (user/developer flagged)
 * - navigationInterruption (boolean + state transition)
 */

export type ResearchEventType =
  | 'sensor_tick'
  | 'hazard_detected'
  | 'audio_warning'
  | 'navigation_interruption'
  | 'false_alert_marked'
  | 'fail_safe_triggered';

export interface ResearchLogEntry {
  id: string;
  recordedAtMs: number;
  eventType: ResearchEventType;
  sensorTimestampMs: number | null;
  cameraFrameAgeMs: number | null;
  hazardDetectionLatencyMs: number | null;
  audioWarningLatencyMs: number | null;
  falseAlert: boolean;
  navigationInterruption: boolean;
  navigationState: string | null;
  notes: string;
}

const MAX_LOG_ENTRIES = 5000;

function escapeCsvCell(value: string | number | boolean | null): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export class ResearchInstrumentationLogger {
  private entries: ResearchLogEntry[] = [];
  private seq = 1;

  public record(
    partial: Omit<ResearchLogEntry, 'id' | 'recordedAtMs'> & { recordedAtMs?: number }
  ): ResearchLogEntry {
    const entry: ResearchLogEntry = {
      id: `log-${this.seq++}`,
      recordedAtMs: partial.recordedAtMs ?? Date.now(),
      eventType: partial.eventType,
      sensorTimestampMs: partial.sensorTimestampMs,
      cameraFrameAgeMs: partial.cameraFrameAgeMs,
      hazardDetectionLatencyMs: partial.hazardDetectionLatencyMs,
      audioWarningLatencyMs: partial.audioWarningLatencyMs,
      falseAlert: partial.falseAlert,
      navigationInterruption: partial.navigationInterruption,
      navigationState: partial.navigationState,
      notes: partial.notes,
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_LOG_ENTRIES) {
      this.entries.shift();
    }
    return entry;
  }

  public markLastAlertAsFalse(note = 'Flagged as false alert by developer'): boolean {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const e = this.entries[i];
      if (e.eventType === 'hazard_detected' || e.eventType === 'audio_warning') {
        e.falseAlert = true;
        e.notes = e.notes ? `${e.notes}; ${note}` : note;
        return true;
      }
    }
    return false;
  }

  public getEntries(): ResearchLogEntry[] {
    return [...this.entries];
  }

  public getSummary(): {
    totalEntries: number;
    hazardCount: number;
    audioWarningCount: number;
    falseAlertCount: number;
    navigationInterruptionCount: number;
  } {
    let hazardCount = 0;
    let audioWarningCount = 0;
    let falseAlertCount = 0;
    let navigationInterruptionCount = 0;

    for (const e of this.entries) {
      if (e.eventType === 'hazard_detected') hazardCount += 1;
      if (e.eventType === 'audio_warning') audioWarningCount += 1;
      if (e.falseAlert) falseAlertCount += 1;
      if (e.navigationInterruption) navigationInterruptionCount += 1;
    }

    return {
      totalEntries: this.entries.length,
      hazardCount,
      audioWarningCount,
      falseAlertCount,
      navigationInterruptionCount,
    };
  }

  public exportCsv(): string {
    const headers = [
      'id',
      'recorded_at_ms',
      'event_type',
      'sensor_timestamp_ms',
      'camera_frame_age_ms',
      'hazard_detection_latency_ms',
      'audio_warning_latency_ms',
      'false_alert',
      'navigation_interruption',
      'navigation_state',
      'notes',
    ];
    const lines = [headers.join(',')];
    for (const e of this.entries) {
      lines.push(
        [
          escapeCsvCell(e.id),
          escapeCsvCell(e.recordedAtMs),
          escapeCsvCell(e.eventType),
          escapeCsvCell(e.sensorTimestampMs),
          escapeCsvCell(e.cameraFrameAgeMs),
          escapeCsvCell(e.hazardDetectionLatencyMs),
          escapeCsvCell(e.audioWarningLatencyMs),
          escapeCsvCell(e.falseAlert),
          escapeCsvCell(e.navigationInterruption),
          escapeCsvCell(e.navigationState),
          escapeCsvCell(e.notes),
        ].join(',')
      );
    }
    return lines.join('\n');
  }

  public clear(): void {
    this.entries = [];
  }
}

export const researchLogger = new ResearchInstrumentationLogger();
