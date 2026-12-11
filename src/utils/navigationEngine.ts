/**
 * Persistent closed-loop navigation state machine for SENTRA.
 *
 * Maintains the user's destination across hazard interruptions, pauses, and
 * visual reassessments. Never assumes an unobserved path is safe: resuming
 * navigation after a hazard stop or pause requires fresh visual confirmation
 * captured after entering REASSESSING with sufficient perception confidence.
 */

export type NavigationState =
  | 'IDLE'
  | 'NAVIGATING'
  | 'HAZARD_STOP'
  | 'REASSESSING'
  | 'PAUSED'
  | 'ARRIVED';

export type NavigationHazardLevel = 'none_detected' | 'caution' | 'critical' | 'unknown';

export interface NavigationPerceptionInput {
  now?: number;
  hazardLevel: NavigationHazardLevel;
  hazardReason?: string | null;
  visualFresh: boolean;
  frameTimestamp: number | null;
  allowDirectionalGuidance: boolean;
  failSafeSuspended?: boolean;
  failSafeReason?: string | null;
}

export interface NavigationTransitionEvent {
  timestamp: number;
  from: NavigationState;
  to: NavigationState;
  reason: string;
  destination: string | null;
}

export interface NavigationSnapshot {
  state: NavigationState;
  destination: string | null;
  startedAt: number | null;
  updatedAt: number;
  interruptionCount: number;
  lastHazardReason: string | null;
  pauseReason: string | null;
  reassessmentRequestedAt: number | null;
  lastVisualConfirmationAt: number | null;
  canIssueDirectionalGuidance: boolean;
  history: NavigationTransitionEvent[];
}

const MAX_HISTORY_ENTRIES = 50;

export class PersistentNavigationEngine {
  private state: NavigationState = 'IDLE';
  private destination: string | null = null;
  private startedAt: number | null = null;
  private updatedAt: number = Date.now();
  private interruptionCount = 0;
  private lastHazardReason: string | null = null;
  private pauseReason: string | null = null;
  private reassessmentRequestedAt: number | null = null;
  private lastVisualConfirmationAt: number | null = null;
  private history: NavigationTransitionEvent[] = [];
  private listeners = new Set<(snapshot: NavigationSnapshot, transition?: NavigationTransitionEvent) => void>();

  public subscribe(
    listener: (snapshot: NavigationSnapshot, transition?: NavigationTransitionEvent) => void
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): NavigationSnapshot {
    return {
      state: this.state,
      destination: this.destination,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      interruptionCount: this.interruptionCount,
      lastHazardReason: this.lastHazardReason,
      pauseReason: this.pauseReason,
      reassessmentRequestedAt: this.reassessmentRequestedAt,
      lastVisualConfirmationAt: this.lastVisualConfirmationAt,
      canIssueDirectionalGuidance: this.state === 'NAVIGATING',
      history: [...this.history],
    };
  }

  public startNavigation(destination: string, now = Date.now()): NavigationSnapshot {
    const clean = destination.trim();
    if (!clean) {
      return this.getSnapshot();
    }
    this.destination = clean;
    this.startedAt = now;
    this.interruptionCount = 0;
    this.lastHazardReason = null;
    this.pauseReason = null;
    this.reassessmentRequestedAt = now;
    // Start in REASSESSING so an unobserved path is never assumed safe until fresh visual info arrives.
    this.transitionTo('REASSESSING', `Destination set: ${clean}. Awaiting fresh visual check.`, now);
    return this.getSnapshot();
  }

  public pause(reason = 'Paused by user', now = Date.now()): NavigationSnapshot {
    if (this.state === 'IDLE' || this.state === 'ARRIVED' || this.state === 'PAUSED') {
      return this.getSnapshot();
    }
    this.pauseReason = reason;
    this.transitionTo('PAUSED', reason, now);
    return this.getSnapshot();
  }

  public resume(now = Date.now()): NavigationSnapshot {
    if (!this.destination) {
      return this.getSnapshot();
    }
    if (this.state === 'PAUSED' || this.state === 'HAZARD_STOP') {
      this.pauseReason = null;
      this.reassessmentRequestedAt = now;
      this.transitionTo('REASSESSING', 'Resuming navigation; awaiting fresh visual reassessment.', now);
    }
    return this.getSnapshot();
  }

  public markArrived(now = Date.now()): NavigationSnapshot {
    if (!this.destination || this.state === 'IDLE' || this.state === 'ARRIVED') {
      return this.getSnapshot();
    }
    this.pauseReason = null;
    this.transitionTo('ARRIVED', `Arrived at destination: ${this.destination}`, now);
    return this.getSnapshot();
  }

  public cancel(now = Date.now()): NavigationSnapshot {
    if (this.state === 'IDLE') {
      return this.getSnapshot();
    }
    const prevDest = this.destination;
    this.destination = null;
    this.startedAt = null;
    this.pauseReason = null;
    this.reassessmentRequestedAt = null;
    this.transitionTo('IDLE', prevDest ? `Navigation cancelled (${prevDest}).` : 'Navigation cancelled.', now);
    return this.getSnapshot();
  }

  /**
   * Continuous closed-loop perception update. Evaluates obstacle hazards,
   * fail-safe conditions, and fresh visual confirmation on every sensor/frame tick.
   */
  public updatePerception(input: NavigationPerceptionInput): NavigationSnapshot {
    const now = input.now ?? Date.now();
    if (this.state === 'IDLE' || this.state === 'ARRIVED') {
      return this.getSnapshot();
    }

    // 1. Critical proximity hazard always preempts active navigation or reassessment.
    if (input.hazardLevel === 'critical') {
      const reason = input.hazardReason || 'Critical proximity hazard detected.';
      this.lastHazardReason = reason;
      if (this.state !== 'HAZARD_STOP') {
        this.interruptionCount += 1;
        this.transitionTo('HAZARD_STOP', reason, now);
      }
      return this.getSnapshot();
    }

    // 2. Fail-safe suspension (e.g., Wi-Fi loss, camera failure, sensor failure) suspends navigation.
    if (input.failSafeSuspended) {
      const reason = input.failSafeReason || 'Navigation suspended by fail-safe.';
      if (this.state === 'NAVIGATING' || this.state === 'REASSESSING') {
        this.interruptionCount += 1;
        this.pauseReason = reason;
        this.transitionTo('PAUSED', reason, now);
      }
      return this.getSnapshot();
    }

    // 3. Recovery from HAZARD_STOP always enters REASSESSING first.
    if (this.state === 'HAZARD_STOP') {
      this.reassessmentRequestedAt = now;
      this.transitionTo('REASSESSING', 'Hazard cleared; awaiting fresh visual reassessment before resuming.', now);
      return this.getSnapshot();
    }

    // 4. Active NAVIGATING requires continuous fresh visual info and sufficient confidence.
    if (this.state === 'NAVIGATING') {
      if (!input.visualFresh || !input.allowDirectionalGuidance) {
        const reason = !input.visualFresh
          ? 'Fresh visual information unavailable; suspending navigation.'
          : 'Perception confidence insufficient for safe directional guidance.';
        this.interruptionCount += 1;
        this.reassessmentRequestedAt = now;
        this.transitionTo('REASSESSING', reason, now);
      } else if (input.frameTimestamp !== null) {
        this.lastVisualConfirmationAt = input.frameTimestamp;
      }
      return this.getSnapshot();
    }

    // 5. REASSESSING only promotes to NAVIGATING when a frame captured AFTER reassessmentRequestedAt
    //    is fresh and perception confidence permits directional guidance.
    if (this.state === 'REASSESSING') {
      const reqAt = this.reassessmentRequestedAt ?? 0;
      const hasPostReassessmentFrame =
        input.visualFresh &&
        input.frameTimestamp !== null &&
        input.frameTimestamp >= reqAt;

      if (hasPostReassessmentFrame && input.allowDirectionalGuidance) {
        this.lastVisualConfirmationAt = input.frameTimestamp;
        this.pauseReason = null;
        this.transitionTo(
          'NAVIGATING',
          `Fresh visual confirmation received; resuming navigation to ${this.destination}.`,
          now
        );
      }
      return this.getSnapshot();
    }

    return this.getSnapshot();
  }

  private transitionTo(next: NavigationState, reason: string, now: number): void {
    const prev = this.state;
    this.state = next;
    this.updatedAt = now;
    const evt: NavigationTransitionEvent = {
      timestamp: now,
      from: prev,
      to: next,
      reason,
      destination: this.destination,
    };
    this.history.push(evt);
    if (this.history.length > MAX_HISTORY_ENTRIES) {
      this.history.shift();
    }
    const snap = this.getSnapshot();
    this.listeners.forEach((listener) => {
      try {
        listener(snap, evt);
      } catch {
        // Ignore subscriber errors
      }
    });
  }
}
