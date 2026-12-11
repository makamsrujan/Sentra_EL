import { describe, it, expect, vi } from 'vitest';
import { PersistentNavigationEngine } from '../src/utils/navigationEngine';
import { LatestFrameProcessor, computeAdaptiveStreamParams } from '../src/utils/cameraStreamOptimizer';
import { PriorityAudioManager } from '../src/utils/priorityAudio';
import { evaluatePerceptionConfidence } from '../src/utils/confidencePerception';
import { FailSafeManager } from '../src/utils/failSafeManager';
import { ResearchInstrumentationLogger } from '../src/utils/researchLogger';
import type { SensorFusionSummary } from '../src/types/deviceProtocol';

function makeHealthyFusion(overrides: Partial<SensorFusionSummary> = {}): SensorFusionSummary {
  return {
    evaluatedAt: 10_000,
    deviceConnected: true,
    sourceMode: 'hardware',
    forwardStatus: 'valid',
    forwardDistanceCm: 150,
    imuStatus: 'valid',
    imuCalibrated: true,
    headPitchDeg: 0,
    headMotionLevel: 'steady',
    cameraStatus: 'valid',
    vl53l5cxStatus: 'unavailable',
    wm8960Status: 'unavailable',
    downwardDropOffCapable: false,
    forwardObstruction: 'none_detected',
    summaryText: 'Healthy',
    advisories: [],
    ...overrides,
  };
}

describe('Closed-Loop Assistive Navigation Upgrade', () => {
  describe('PersistentNavigationEngine', () => {
    it('maintains destination across hazard stops and requires fresh visual reassessment before resuming', () => {
      const engine = new PersistentNavigationEngine();
      expect(engine.getSnapshot().state).toBe('IDLE');

      // Starting navigation enters REASSESSING (never assumes unobserved path is safe)
      let snap = engine.startNavigation('Front Door', 1000);
      expect(snap.state).toBe('REASSESSING');
      expect(snap.destination).toBe('Front Door');
      expect(snap.canIssueDirectionalGuidance).toBe(false);

      // Stale frame from before reassessment does NOT promote to NAVIGATING
      snap = engine.updatePerception({
        now: 1100,
        hazardLevel: 'none_detected',
        visualFresh: true,
        frameTimestamp: 900,
        allowDirectionalGuidance: true,
      });
      expect(snap.state).toBe('REASSESSING');

      // Fresh frame captured after reassessment promotes to NAVIGATING
      snap = engine.updatePerception({
        now: 1200,
        hazardLevel: 'none_detected',
        visualFresh: true,
        frameTimestamp: 1150,
        allowDirectionalGuidance: true,
      });
      expect(snap.state).toBe('NAVIGATING');
      expect(snap.canIssueDirectionalGuidance).toBe(true);

      // Critical hazard interrupts navigation -> HAZARD_STOP while preserving destination
      snap = engine.updatePerception({
        now: 1500,
        hazardLevel: 'critical',
        hazardReason: 'Obstacle at 30 cm',
        visualFresh: true,
        frameTimestamp: 1450,
        allowDirectionalGuidance: false,
      });
      expect(snap.state).toBe('HAZARD_STOP');
      expect(snap.destination).toBe('Front Door');
      expect(snap.interruptionCount).toBe(1);

      // Hazard clears -> enters REASSESSING (not NAVIGATING directly)
      snap = engine.updatePerception({
        now: 2000,
        hazardLevel: 'none_detected',
        visualFresh: true,
        frameTimestamp: 1900,
        allowDirectionalGuidance: true,
      });
      expect(snap.state).toBe('REASSESSING');

      // Fresh frame after reassessment resumes NAVIGATING with original destination intact
      snap = engine.updatePerception({
        now: 2200,
        hazardLevel: 'none_detected',
        visualFresh: true,
        frameTimestamp: 2150,
        allowDirectionalGuidance: true,
      });
      expect(snap.state).toBe('NAVIGATING');
      expect(snap.destination).toBe('Front Door');

      // User pauses and marks arrived
      snap = engine.pause('User requested pause', 2500);
      expect(snap.state).toBe('PAUSED');
      snap = engine.resume(2600);
      expect(snap.state).toBe('REASSESSING');
      snap = engine.markArrived(3000);
      expect(snap.state).toBe('ARRIVED');
    });

    it('suspends navigation when fresh visual information is unavailable', () => {
      const engine = new PersistentNavigationEngine();
      engine.startNavigation('Kitchen', 1000);
      engine.updatePerception({
        now: 1100,
        hazardLevel: 'none_detected',
        visualFresh: true,
        frameTimestamp: 1050,
        allowDirectionalGuidance: true,
      });
      expect(engine.getSnapshot().state).toBe('NAVIGATING');

      const snap = engine.updatePerception({
        now: 5000,
        hazardLevel: 'none_detected',
        visualFresh: false,
        frameTimestamp: 1050,
        allowDirectionalGuidance: false,
      });
      expect(snap.state).toBe('REASSESSING');
      expect(snap.canIssueDirectionalGuidance).toBe(false);
    });
  });

  describe('LatestFrameProcessor & Adaptive Streaming', () => {
    it('discards stale, out-of-order, and duplicate frames while keeping only the latest frame', () => {
      const proc = new LatestFrameProcessor(2000);

      // Stale frame rejected
      expect(
        proc.ingest({ sequence: 1, captureTimestampMs: 1000, receivedTimestampMs: 4000, sizeBytes: 1024 }, 4000)
      ).toMatchObject({ accepted: false, reason: 'stale_frame' });

      // Fresh frame accepted
      expect(
        proc.ingest(
          { sequence: 2, captureTimestampMs: 3900, receivedTimestampMs: 4000, sizeBytes: 1024, contentHash: 'abc' },
          4000
        )
      ).toMatchObject({ accepted: true, reason: 'accepted' });

      // Out-of-order sequence rejected
      expect(
        proc.ingest(
          { sequence: 2, captureTimestampMs: 4100, receivedTimestampMs: 4150, sizeBytes: 1024, contentHash: 'def' },
          4150
        )
      ).toMatchObject({ accepted: false, reason: 'out_of_order_sequence' });

      // Duplicate content hash rejected
      expect(
        proc.ingest(
          { sequence: 3, captureTimestampMs: 4200, receivedTimestampMs: 4250, sizeBytes: 1024, contentHash: 'abc' },
          4250
        )
      ).toMatchObject({ accepted: false, reason: 'duplicate_frame' });

      const stats = proc.getStats(4300);
      expect(stats.acceptedCount).toBe(1);
      expect(stats.staleDroppedCount).toBe(1);
      expect(stats.outOfOrderDroppedCount).toBe(1);
      expect(stats.duplicateDroppedCount).toBe(1);
    });

    it('adapts streaming parameters to bandwidth latency and failures', () => {
      expect(computeAdaptiveStreamParams({ avgUploadLatencyMs: 120, consecutiveFailures: 0 }).bandwidthTier).toBe('high');
      expect(computeAdaptiveStreamParams({ avgUploadLatencyMs: 500, consecutiveFailures: 0 }).bandwidthTier).toBe('medium');
      expect(computeAdaptiveStreamParams({ avgUploadLatencyMs: 1200, consecutiveFailures: 3 }).bandwidthTier).toBe('low');
    });
  });

  describe('PriorityAudioManager', () => {
    it('interrupts Gemini audio for emergency/safety alerts and suppresses cooldown duplicates', () => {
      const interruptGeminiAudio = vi.fn();
      const speak = vi.fn();
      const stopLocalSpeech = vi.fn();
      const playLocalWarningChime = vi.fn();

      const audio = new PriorityAudioManager({
        interruptGeminiAudio,
        speak,
        stopLocalSpeech,
        playLocalWarningChime,
      });

      // Lower priority general description starts
      const r1 = audio.dispatch({ text: 'A wooden table ahead.', priority: 'general_description', now: 1000 });
      expect(r1.dispatched).toBe(true);
      expect(r1.interruptedGemini).toBe(false);

      // Emergency interrupts both Gemini and lower priority speech + plays local chime
      const r2 = audio.dispatch({
        text: 'Stop! Obstacle 30 cm ahead.',
        priority: 'emergency',
        dedupeKey: 'tof-critical',
        now: 1200,
      });
      expect(r2.dispatched).toBe(true);
      expect(r2.interruptedGemini).toBe(true);
      expect(r2.interruptedLowerPriority).toBe(true);
      expect(interruptGeminiAudio).toHaveBeenCalledTimes(1);
      expect(playLocalWarningChime).toHaveBeenCalledTimes(1);

      // Duplicate emergency within cooldown is suppressed
      const r3 = audio.dispatch({
        text: 'Stop! Obstacle 30 cm ahead.',
        priority: 'emergency',
        dedupeKey: 'tof-critical',
        now: 1800,
      });
      expect(r3.dispatched).toBe(false);
      expect(r3.suppressedReason).toBe('cooldown_duplicate');

      // Navigation cannot interrupt active emergency
      const r4 = audio.dispatch({ text: 'Turn slightly left.', priority: 'navigation', now: 1900 });
      expect(r4.dispatched).toBe(false);
      expect(r4.suppressedReason).toBe('lower_priority_active');
    });
  });

  describe('Confidence-Aware Perception & Fail-Safe Manager', () => {
    it('blocks directional guidance on stale frames, rapid motion, or sensor-vision disagreement', () => {
      const healthy = evaluatePerceptionConfidence({
        fusion: makeHealthyFusion(),
        frameAgeMs: 400,
        visionReportsPathClear: true,
      });
      expect(healthy.tier).toBe('high');
      expect(healthy.allowDirectionalGuidance).toBe(true);

      const stale = evaluatePerceptionConfidence({
        fusion: makeHealthyFusion(),
        frameAgeMs: 5500,
      });
      expect(stale.allowDirectionalGuidance).toBe(false);
      expect(stale.tier).toBe('insufficient');

      const rapidMotion = evaluatePerceptionConfidence({
        fusion: makeHealthyFusion({ headMotionLevel: 'rapid' }),
        frameAgeMs: 300,
      });
      expect(rapidMotion.allowDirectionalGuidance).toBe(false);

      const disagreement = evaluatePerceptionConfidence({
        fusion: makeHealthyFusion({ forwardObstruction: 'critical', forwardDistanceCm: 35 }),
        frameAgeMs: 300,
        visionReportsPathClear: true,
      });
      expect(disagreement.sensorVisionAgreement).toBe('disagree');
      expect(disagreement.allowDirectionalGuidance).toBe(false);
    });

    it('suspends navigation on Gemini disconnection while preserving local proximity warnings', () => {
      const failSafe = new FailSafeManager(10_000);
      const res = failSafe.evaluate(
        {
          networkOnline: true,
          deviceConnected: true,
          fusion: makeHealthyFusion(),
          geminiSessionConnected: false,
          audioOutputAvailable: true,
        },
        1000
      );
      expect(res.degraded).toBe(true);
      expect(res.activeFaults).toContain('gemini_disconnected');
      expect(res.suspendNavigation).toBe(true);
      expect(res.localProximityWarningsAvailable).toBe(true);
      expect(res.announcement).toContain('Local proximity warnings remain active');
    });

    it('supports browser-only fail-safe evaluation without false sensor_failure while still catching network/camera/Gemini drops', () => {
      const failSafe = new FailSafeManager(10_000);
      const browserNominal = failSafe.evaluate(
        {
          networkOnline: true,
          deviceConnected: false,
          fusion: makeHealthyFusion({
            deviceConnected: false,
            forwardStatus: 'unavailable',
            forwardDistanceCm: null,
            imuStatus: 'unavailable',
            cameraStatus: 'valid',
          }),
          geminiSessionConnected: true,
          audioOutputAvailable: true,
          requireWearableSensors: false,
        },
        1000
      );
      expect(browserNominal.degraded).toBe(false);
      expect(browserNominal.activeFaults).toEqual([]);
      expect(browserNominal.suspendNavigation).toBe(false);

      const browserCamFail = failSafe.evaluate(
        {
          networkOnline: false,
          deviceConnected: false,
          fusion: makeHealthyFusion({
            deviceConnected: false,
            forwardStatus: 'unavailable',
            cameraStatus: 'unavailable',
          }),
          geminiSessionConnected: false,
          audioOutputAvailable: true,
          requireWearableSensors: false,
        },
        2000
      );
      expect(browserCamFail.degraded).toBe(true);
      expect(browserCamFail.activeFaults).not.toContain('sensor_failure');
      expect(browserCamFail.activeFaults).toEqual([
        'wifi_disconnected',
        'camera_failure',
        'gemini_disconnected',
      ]);
      expect(browserCamFail.suspendNavigation).toBe(true);
    });

    it('runs end-to-end closed-loop frame freshness, perception confidence, and 6-state navigation cycle', () => {
      const proc = new LatestFrameProcessor(2000);
      const nav = new PersistentNavigationEngine();

      // 1. Start navigation -> REASSESSING (never assumes unobserved path is safe)
      let snap = nav.startNavigation('Main Exit', 1000);
      expect(snap.state).toBe('REASSESSING');

      // 2. Fresh frame arrives after startNavigation -> confidence allows NAVIGATING
      const ingest1 = proc.ingest(
        { sequence: 1, captureTimestampMs: 1100, receivedTimestampMs: 1120, sizeBytes: 800, contentHash: 'f1' },
        1150
      );
      expect(ingest1.accepted).toBe(true);
      let latest = proc.getLatestFreshFrame(1200);
      let conf = evaluatePerceptionConfidence({
        fusion: makeHealthyFusion({ cameraStatus: latest.fresh ? 'valid' : 'stale' }),
        frameAgeMs: latest.ageMs,
        maxFreshFrameAgeMs: 2000,
      });
      snap = nav.updatePerception({
        now: 1200,
        hazardLevel: 'none_detected',
        visualFresh: latest.fresh,
        frameTimestamp: latest.frame?.captureTimestampMs ?? null,
        allowDirectionalGuidance: conf.allowDirectionalGuidance,
      });
      expect(snap.state).toBe('NAVIGATING');

      // 3. Frame becomes stale -> NAVIGATING suspends into REASSESSING
      latest = proc.getLatestFreshFrame(5000);
      conf = evaluatePerceptionConfidence({
        fusion: makeHealthyFusion({ cameraStatus: latest.fresh ? 'valid' : 'stale' }),
        frameAgeMs: latest.ageMs,
        maxFreshFrameAgeMs: 2000,
      });
      expect(conf.allowDirectionalGuidance).toBe(false);
      snap = nav.updatePerception({
        now: 5000,
        hazardLevel: 'none_detected',
        visualFresh: latest.fresh,
        frameTimestamp: latest.frame?.captureTimestampMs ?? null,
        allowDirectionalGuidance: conf.allowDirectionalGuidance,
      });
      expect(snap.state).toBe('REASSESSING');

      // 4. Critical ToF obstacle -> HAZARD_STOP preserving destination
      snap = nav.updatePerception({
        now: 5200,
        hazardLevel: 'critical',
        hazardReason: 'Obstacle at 30 cm',
        visualFresh: true,
        frameTimestamp: 5150,
        allowDirectionalGuidance: false,
      });
      expect(snap.state).toBe('HAZARD_STOP');
      expect(snap.destination).toBe('Main Exit');

      // 5. Obstacle clears -> enters REASSESSING first, then promotes to NAVIGATING only on fresh post-reassessment frame
      snap = nav.updatePerception({
        now: 5500,
        hazardLevel: 'none_detected',
        visualFresh: true,
        frameTimestamp: 5400,
        allowDirectionalGuidance: true,
      });
      expect(snap.state).toBe('REASSESSING');

      proc.ingest(
        { sequence: 2, captureTimestampMs: 5600, receivedTimestampMs: 5620, sizeBytes: 850, contentHash: 'f2' },
        5650
      );
      latest = proc.getLatestFreshFrame(5700);
      conf = evaluatePerceptionConfidence({
        fusion: makeHealthyFusion({ cameraStatus: latest.fresh ? 'valid' : 'stale' }),
        frameAgeMs: latest.ageMs,
        maxFreshFrameAgeMs: 2000,
      });
      snap = nav.updatePerception({
        now: 5700,
        hazardLevel: 'none_detected',
        visualFresh: latest.fresh,
        frameTimestamp: latest.frame?.captureTimestampMs ?? null,
        allowDirectionalGuidance: conf.allowDirectionalGuidance,
      });
      expect(snap.state).toBe('NAVIGATING');
      expect(snap.destination).toBe('Main Exit');
    });
  });

  describe('ResearchInstrumentationLogger', () => {
    it('logs events, marks false alerts, and exports valid CSV', () => {
      const logger = new ResearchInstrumentationLogger();
      logger.record({
        recordedAtMs: 1000,
        eventType: 'hazard_detected',
        sensorTimestampMs: 950,
        cameraFrameAgeMs: 320,
        hazardDetectionLatencyMs: 50,
        audioWarningLatencyMs: 12,
        falseAlert: false,
        navigationInterruption: true,
        navigationState: 'HAZARD_STOP',
        notes: 'Forward VL53L0X 32 cm',
      });

      expect(logger.markLastAlertAsFalse('Glare reflection')).toBe(true);
      const summary = logger.getSummary();
      expect(summary.totalEntries).toBe(1);
      expect(summary.falseAlertCount).toBe(1);
      expect(summary.navigationInterruptionCount).toBe(1);

      const csv = logger.exportCsv();
      const lines = csv.split('\n');
      expect(lines.length).toBe(2);
      expect(lines[0]).toContain('sensor_timestamp_ms,camera_frame_age_ms,hazard_detection_latency_ms');
      expect(lines[1]).toContain('hazard_detected,950,320,50,12,true,true,HAZARD_STOP');
    });
  });
});
