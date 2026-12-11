/**
 * Priority-based audio arbitration for SENTRA.
 *
 * Priorities (highest to lowest):
 *   5: emergency           - immediate hazard stop; interrupts Gemini Live + lower TTS, plays local chime
 *   4: safety              - caution/degraded warning; interrupts Gemini Live + lower TTS
 *   3: navigation          - directional guidance; interrupts user_query & general_description
 *   2: user_query          - direct response to user question
 *   1: general_description - ambient scene description
 *
 * Includes deduplication / cooldown suppression to prevent repeated unnecessary warnings.
 */

import { playChime, speakText, stopSpeaking } from './audio';

export type AudioPriority =
  | 'emergency'
  | 'safety'
  | 'navigation'
  | 'user_query'
  | 'general_description';

export const AUDIO_PRIORITY_RANK: Record<AudioPriority, number> = {
  emergency: 5,
  safety: 4,
  navigation: 3,
  user_query: 2,
  general_description: 1,
};

export interface PriorityAudioRequest {
  text: string;
  priority: AudioPriority;
  dedupeKey?: string;
  cooldownMs?: number;
  playLocalChime?: boolean;
  rate?: number;
  now?: number;
}

export interface PriorityAudioResult {
  dispatched: boolean;
  interruptedGemini: boolean;
  interruptedLowerPriority: boolean;
  suppressedReason?: 'cooldown_duplicate' | 'lower_priority_active' | 'empty_text';
  latencyMs: number;
}

export interface PriorityAudioCallbacks {
  interruptGeminiAudio?: () => void;
  speak?: (text: string, opts: { rate?: number; force?: boolean; onEnd?: () => void }) => void;
  stopLocalSpeech?: () => void;
  playLocalWarningChime?: () => void;
  onDispatched?: (req: PriorityAudioRequest, result: PriorityAudioResult) => void;
}

const DEFAULT_COOLDOWN_MS: Record<AudioPriority, number> = {
  emergency: 2500,
  safety: 5000,
  navigation: 3000,
  user_query: 0,
  general_description: 4000,
};

export class PriorityAudioManager {
  private activePriority: AudioPriority | null = null;
  private lastEmittedByKey = new Map<string, number>();
  private callbacks: PriorityAudioCallbacks;
  private suppressedCount = 0;
  private dispatchedCount = 0;

  constructor(callbacks: PriorityAudioCallbacks = {}) {
    this.callbacks = callbacks;
  }

  public setGeminiInterrupter(fn?: () => void): void {
    this.callbacks.interruptGeminiAudio = fn;
  }

  public getActivePriority(): AudioPriority | null {
    return this.activePriority;
  }

  public getStats(): { dispatchedCount: number; suppressedCount: number; activePriority: AudioPriority | null } {
    return {
      dispatchedCount: this.dispatchedCount,
      suppressedCount: this.suppressedCount,
      activePriority: this.activePriority,
    };
  }

  public clearActive(): void {
    this.activePriority = null;
  }

  public reset(): void {
    this.activePriority = null;
    this.lastEmittedByKey.clear();
    this.suppressedCount = 0;
    this.dispatchedCount = 0;
  }

  public dispatch(request: PriorityAudioRequest): PriorityAudioResult {
    const startMs = request.now ?? Date.now();
    const cleanText = request.text.trim();
    if (!cleanText) {
      return {
        dispatched: false,
        interruptedGemini: false,
        interruptedLowerPriority: false,
        suppressedReason: 'empty_text',
        latencyMs: 0,
      };
    }

    const incomingRank = AUDIO_PRIORITY_RANK[request.priority];
    const activeRank = this.activePriority ? AUDIO_PRIORITY_RANK[this.activePriority] : 0;

    // Deduplication / cooldown check
    const key = request.dedupeKey || `${request.priority}:${cleanText.toLowerCase()}`;
    const cooldown = request.cooldownMs ?? DEFAULT_COOLDOWN_MS[request.priority];
    if (cooldown > 0) {
      const prevAt = this.lastEmittedByKey.get(key);
      if (prevAt !== undefined && startMs - prevAt < cooldown) {
        this.suppressedCount += 1;
        return {
          dispatched: false,
          interruptedGemini: false,
          interruptedLowerPriority: false,
          suppressedReason: 'cooldown_duplicate',
          latencyMs: 0,
        };
      }
    }

    // Do not interrupt higher-priority active speech
    if (activeRank > incomingRank) {
      this.suppressedCount += 1;
      return {
        dispatched: false,
        interruptedGemini: false,
        interruptedLowerPriority: false,
        suppressedReason: 'lower_priority_active',
        latencyMs: 0,
      };
    }

    let interruptedGemini = false;
    let interruptedLowerPriority = false;

    // Immediately interrupt Gemini Live audio for emergency or safety warnings
    if (request.priority === 'emergency' || request.priority === 'safety') {
      if (this.callbacks.interruptGeminiAudio) {
        this.callbacks.interruptGeminiAudio();
        interruptedGemini = true;
      }
    }

    // Interrupt lower-priority local speech
    if (activeRank > 0 && activeRank <= incomingRank) {
      interruptedLowerPriority = true;
      (this.callbacks.stopLocalSpeech ?? stopSpeaking)();
    }

    // Low-latency local warning chime before TTS for critical alerts
    if (request.playLocalChime ?? request.priority === 'emergency') {
      (this.callbacks.playLocalWarningChime ?? (() => playChime('hazard')))();
    }

    this.activePriority = request.priority;
    this.lastEmittedByKey.set(key, startMs);
    this.dispatchedCount += 1;

    const speakFn =
      this.callbacks.speak ??
      ((text, opts) =>
        speakText(text, {
          rate: opts.rate ?? (request.priority === 'emergency' ? 1.2 : 1.05),
          force: opts.force,
          onEnd: opts.onEnd,
        }));

    speakFn(cleanText, {
      rate: request.rate ?? (request.priority === 'emergency' ? 1.2 : 1.05),
      force: request.priority === 'emergency',
      onEnd: () => {
        if (this.activePriority === request.priority) {
          this.activePriority = null;
        }
      },
    });

    const endMs = request.now ?? Date.now();
    const result: PriorityAudioResult = {
      dispatched: true,
      interruptedGemini,
      interruptedLowerPriority,
      latencyMs: Math.max(0, endMs - startMs),
    };
    this.callbacks.onDispatched?.(request, result);
    return result;
  }
}
