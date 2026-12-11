/**
 * Real-time camera stream optimization for SENTRA.
 *
 * Implements:
 * - Capture timestamp & sequence number tracking
 * - Latest-frame-only processing (no unbounded frame queues)
 * - Stale and duplicate frame discarding
 * - Bandwidth-adaptive JPEG quality and frame interval control
 */

export interface TimestampedFrame {
  sequence: number;
  captureTimestampMs: number;
  receivedTimestampMs: number;
  sizeBytes: number;
  contentHash?: string | null;
  dataUrl?: string | null;
}

export interface AdaptiveStreamParams {
  jpegQuality: number; // 10 (best) .. 30 (most compressed)
  frameIntervalMs: number; // 300 .. 2500 ms
  frameSize: 'QVGA' | 'VGA' | 'SVGA';
  bandwidthTier: 'high' | 'medium' | 'low';
}

export interface FrameIngestionDecision {
  accepted: boolean;
  reason: 'accepted' | 'stale_frame' | 'out_of_order_sequence' | 'duplicate_frame';
  frameAgeMs: number;
}

export interface CameraStreamStats {
  acceptedCount: number;
  staleDroppedCount: number;
  duplicateDroppedCount: number;
  outOfOrderDroppedCount: number;
  latestSequence: number | null;
  latestCaptureTimestampMs: number | null;
  lastFrameAgeMs: number | null;
}

export class LatestFrameProcessor {
  private latestFrame: TimestampedFrame | null = null;
  private maxFrameAgeMs: number;
  private acceptedCount = 0;
  private staleDroppedCount = 0;
  private duplicateDroppedCount = 0;
  private outOfOrderDroppedCount = 0;

  constructor(maxFrameAgeMs = 3000) {
    this.maxFrameAgeMs = Math.max(250, maxFrameAgeMs);
  }

  /**
   * Evaluates an incoming frame and replaces the single latest-frame slot only
   * if it is fresh, strictly newer in sequence, and not a duplicate.
   */
  public ingest(frame: TimestampedFrame, now = Date.now()): FrameIngestionDecision {
    const frameAgeMs = Math.max(0, now - frame.captureTimestampMs);

    if (frameAgeMs > this.maxFrameAgeMs) {
      this.staleDroppedCount += 1;
      return { accepted: false, reason: 'stale_frame', frameAgeMs };
    }

    if (this.latestFrame) {
      if (frame.sequence <= this.latestFrame.sequence) {
        this.outOfOrderDroppedCount += 1;
        return { accepted: false, reason: 'out_of_order_sequence', frameAgeMs };
      }

      if (
        frame.contentHash &&
        this.latestFrame.contentHash &&
        frame.contentHash === this.latestFrame.contentHash
      ) {
        this.duplicateDroppedCount += 1;
        return { accepted: false, reason: 'duplicate_frame', frameAgeMs };
      }
    }

    // Latest-frame-only: overwrite the single slot, never queue.
    this.latestFrame = { ...frame };
    this.acceptedCount += 1;
    return { accepted: true, reason: 'accepted', frameAgeMs };
  }

  public getLatestFreshFrame(now = Date.now()): { frame: TimestampedFrame | null; ageMs: number | null; fresh: boolean } {
    if (!this.latestFrame) {
      return { frame: null, ageMs: null, fresh: false };
    }
    const ageMs = Math.max(0, now - this.latestFrame.captureTimestampMs);
    const fresh = ageMs <= this.maxFrameAgeMs;
    return {
      frame: fresh ? this.latestFrame : null,
      ageMs,
      fresh,
    };
  }

  public getStats(now = Date.now()): CameraStreamStats {
    const lastFrameAgeMs = this.latestFrame
      ? Math.max(0, now - this.latestFrame.captureTimestampMs)
      : null;
    return {
      acceptedCount: this.acceptedCount,
      staleDroppedCount: this.staleDroppedCount,
      duplicateDroppedCount: this.duplicateDroppedCount,
      outOfOrderDroppedCount: this.outOfOrderDroppedCount,
      latestSequence: this.latestFrame?.sequence ?? null,
      latestCaptureTimestampMs: this.latestFrame?.captureTimestampMs ?? null,
      lastFrameAgeMs,
    };
  }

  public reset(): void {
    this.latestFrame = null;
    this.acceptedCount = 0;
    this.staleDroppedCount = 0;
    this.duplicateDroppedCount = 0;
    this.outOfOrderDroppedCount = 0;
  }
}

/**
 * Adapts camera streaming parameters (JPEG quality, upload interval, resolution)
 * to observed upload latency and recent drop/failure rate.
 */
export function computeAdaptiveStreamParams(metrics: {
  avgUploadLatencyMs: number;
  consecutiveFailures: number;
}): AdaptiveStreamParams {
  const latency = Math.max(0, metrics.avgUploadLatencyMs);
  const failures = Math.max(0, metrics.consecutiveFailures);

  if (failures >= 3 || latency >= 900) {
    return {
      jpegQuality: 26,
      frameIntervalMs: 2000,
      frameSize: 'QVGA',
      bandwidthTier: 'low',
    };
  }

  if (failures >= 1 || latency >= 400) {
    return {
      jpegQuality: 18,
      frameIntervalMs: 1200,
      frameSize: 'QVGA',
      bandwidthTier: 'medium',
    };
  }

  return {
    jpegQuality: 12,
    frameIntervalMs: 600,
    frameSize: 'VGA',
    bandwidthTier: 'high',
  };
}
