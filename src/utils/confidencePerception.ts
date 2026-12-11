/**
 * Confidence-aware perception evaluator for SENTRA.
 *
 * Evaluates:
 * - Forward ToF sensor validity
 * - Camera frame freshness
 * - IMU head motion level (rapid motion degrades visual reliability)
 * - Sensor-vision agreement (e.g., ToF critical hazard vs. vision clear)
 *
 * Enforces conservative decision-making: directional navigation instructions
 * are NEVER permitted when images are stale, rapid motion is detected, or
 * sensors disagree / are unreliable.
 */

import type { SensorFusionSummary } from '../types/deviceProtocol';

export type PerceptionConfidenceTier = 'high' | 'degraded' | 'insufficient';

export interface PerceptionConfidenceInput {
  fusion: SensorFusionSummary;
  frameAgeMs: number | null;
  maxFreshFrameAgeMs?: number;
  visionReportsPathClear?: boolean | null;
}

export interface PerceptionConfidenceResult {
  score: number; // 0..1
  tier: PerceptionConfidenceTier;
  allowDirectionalGuidance: boolean;
  sensorVisionAgreement: 'agree' | 'disagree' | 'unverified';
  reasons: string[];
}

export function evaluatePerceptionConfidence(
  input: PerceptionConfidenceInput
): PerceptionConfidenceResult {
  const maxFreshMs = input.maxFreshFrameAgeMs ?? 3000;
  const { fusion, frameAgeMs, visionReportsPathClear } = input;

  let score = 1.0;
  const reasons: string[] = [];

  // 1. Frame freshness check (strictly required for directional guidance)
  const frameFresh =
    fusion.cameraStatus === 'valid' &&
    frameAgeMs !== null &&
    Number.isFinite(frameAgeMs) &&
    frameAgeMs <= maxFreshMs;

  if (!frameFresh) {
    score -= 0.55;
    reasons.push(
      frameAgeMs === null
        ? 'No fresh camera frame available.'
        : `Camera frame is stale (${Math.round(frameAgeMs)} ms > ${maxFreshMs} ms).`
    );
  }

  // 2. Forward ToF sensor validity check
  if (fusion.forwardStatus !== 'valid') {
    score -= 0.25;
    reasons.push(`Forward VL53L0X sensor status is ${fusion.forwardStatus}.`);
  }

  // 3. IMU motion check (rapid head movement causes motion blur)
  if (fusion.headMotionLevel === 'rapid') {
    score -= 0.35;
    reasons.push('Rapid head movement detected; visual frame may be blurred.');
  } else if (fusion.headMotionLevel === 'moving') {
    score -= 0.1;
    reasons.push('Moderate head movement detected.');
  } else if (fusion.imuStatus !== 'valid') {
    score -= 0.1;
    reasons.push(`IMU status is ${fusion.imuStatus}.`);
  }

  // 4. Sensor-vision agreement check
  let sensorVisionAgreement: PerceptionConfidenceResult['sensorVisionAgreement'] = 'unverified';
  if (fusion.forwardStatus === 'valid' && typeof visionReportsPathClear === 'boolean') {
    const tofSeesHazard =
      fusion.forwardObstruction === 'critical' || fusion.forwardObstruction === 'caution';
    if (tofSeesHazard && visionReportsPathClear) {
      sensorVisionAgreement = 'disagree';
      score -= 0.4;
      reasons.push('Sensor disagreement: ToF detects forward obstruction while vision reports clear.');
    } else {
      sensorVisionAgreement = 'agree';
    }
  }

  const clampedScore = Math.max(0, Math.min(1, Number(score.toFixed(2))));

  let tier: PerceptionConfidenceTier = 'high';
  if (clampedScore < 0.45 || !frameFresh || sensorVisionAgreement === 'disagree') {
    tier = 'insufficient';
  } else if (clampedScore < 0.75) {
    tier = 'degraded';
  }

  // Conservative rule: never allow directional instructions on stale images, rapid motion,
  // sensor-vision disagreement, or critical forward obstruction.
  const allowDirectionalGuidance =
    frameFresh &&
    fusion.headMotionLevel !== 'rapid' &&
    sensorVisionAgreement !== 'disagree' &&
    fusion.forwardObstruction !== 'critical' &&
    clampedScore >= 0.5;

  return {
    score: clampedScore,
    tier,
    allowDirectionalGuidance,
    sensorVisionAgreement,
    reasons,
  };
}
