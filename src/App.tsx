/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CameraView, CameraViewHandle } from './components/CameraView';
import { ContextualMemoryView } from './components/ContextualMemoryView';
import { DeviceStatusView } from './components/DeviceStatusView';
import { SettingsDiagnosticsView } from './components/SettingsDiagnosticsView';
import {
  DetectedObject,
  GoalTask,
  HazardAlert,
  SentraMemoryItem,
  SentraMode,
  SentraOperation,
  SentraSection,
  SentraSettings,
  SentraStats,
  SpatialLandmark,
  SpatialRelationship,
  VerificationStep,
  ReachGuidance,
} from './types/sentra';
import type { CameraSourceType, PathSafetyStatus } from './types/deviceProtocol';
import { parseVoiceIntent } from './utils/parser';
import {
  isSpeaking,
  playChime,
  setAudioConfig,
  speakText,
  stopSpeaking,
  subscribeSpeakingState,
} from './utils/audio';
import { useDeviceTelemetry } from './hooks/useDeviceTelemetry';
import { useVoiceAssistant, VoiceAssistantState } from './hooks/useVoiceAssistant';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { OfflineIndicator, PWAInstallButton } from './components/PWAInstallButton';
import {
  analyzeSentraObservation,
  clearAllMemories,
  createMemory,
  deleteMemory,
  fetchMemories,
  updateAudioOwnership,
} from './services/deviceApi';
import { useFirebase } from './contexts/FirebaseContext';
import { useGeminiLiveVoice } from './hooks/useGeminiLiveVoice';
import type { LiveVoiceName } from './lib/firebase';
import { PersistentNavigationEngine, type NavigationSnapshot } from './utils/navigationEngine';
import { PriorityAudioManager } from './utils/priorityAudio';
import { researchLogger } from './utils/researchLogger';
import { evaluateSensorFusion } from './utils/sensorFusion';
import { FailSafeManager, type FailSafeEvaluation } from './utils/failSafeManager';
import { evaluatePerceptionConfidence } from './utils/confidencePerception';
import { type CameraStreamStats } from './utils/cameraStreamOptimizer';
import {
  BatteryWarningTracker,
  resolveBatteryStatus,
  type BrowserBatterySnapshot,
} from './utils/batteryMonitor';
import {
  Mic,
  MicOff,
  Eye,
  Crosshair,
  Compass,
  Bookmark,
  Cpu,
  Sliders,
  RotateCcw,
  Volume2,
  VolumeX,
  Send,
  Sparkles,
  Layers,
  Radio,
  AlertTriangle,
  Wifi,
  WifiOff,
  FlaskConical,
  Menu,
  RefreshCw,
  X,
  PhoneCall,
  PhoneOff,
  LogIn,
  LogOut,
  User as UserIcon,
  Battery,
  BatteryCharging,
  BatteryLow,
  BatteryWarning,
} from 'lucide-react';

const STATS_STORAGE_KEY = 'sentra.stats.v2';
const MEMORY_STORAGE_KEY = 'sentra.memory.v2';
const SETTINGS_STORAGE_KEY = 'sentra.settings.v2';

const DEFAULT_STATS: SentraStats = {
  calls: 0,
  totalMs: 0,
  hazards: 0,
  findsStarted: 0,
  findsDone: 0,
};

const DEFAULT_SETTINGS: SentraSettings = {
  speechRate: 1.05,
  audioFeedback: true,
  voiceMuted: false,
  voiceVolume: 0.9,
  wakeWordEnabled: false,
  cameraFacing: 'environment',
  selectedCameraDeviceId: null,
  cameraSource: 'browser_camera',
  selectedWearableDeviceId: 'ESP32-S3-SENTRA-001',
  autoContinuousFind: true,
  continuousWatchMode: false,
  reachGuidanceEnabled: true,
};

const LANDMARK_KEYWORDS = [
  'door',
  'doorway',
  'desk',
  'table',
  'chair',
  'sofa',
  'couch',
  'bed',
  'counter',
  'sink',
  'window',
  'stairs',
  'shelf',
  'cabinet',
];

function isLandmarkable(label: string): boolean {
  const lower = label.toLowerCase();
  return LANDMARK_KEYWORDS.some((kw) => lower.includes(kw));
}

export default function App() {
  const cameraRef = useRef<CameraViewHandle | null>(null);
  const firebase = useFirebase();

  const [activeSection, setActiveSection] = useState<SentraSection>('assistant');
  const [liveVoicePersona, setLiveVoicePersona] = useState<LiveVoiceName>('Zephyr');

  // Core assistant state
  const isOnline = useOnlineStatus();
  const [isAudioSpeaking, setIsAudioSpeaking] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [showMobileMoreMenu, setShowMobileMoreMenu] = useState(false);
  const [spokenTranscript, setSpokenTranscript] = useState<string>('');
  const [assistantResponse, setAssistantResponse] = useState<string>(
    'Start a real-time conversation, enable "Hey SENTRA", or type a question. Camera is only needed for visual tasks.'
  );
  const [lastAppError, setLastAppError] = useState<string | null>(null);

  // Perception & World Model State (strictly empty until real observations arrive)
  const [detectedObjects, setDetectedObjects] = useState<DetectedObject[]>([]);
  const [detectionTimestamp, setDetectionTimestamp] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [activeHazard, setActiveHazard] = useState<HazardAlert | null>(null);
  const [activePerceptionPrompt, setActivePerceptionPrompt] = useState<string | null>(null);
  const [sceneDescription, setSceneDescription] = useState<string>(
    'No observation analyzed yet. Start a camera stream and capture or ask SENTRA to describe surroundings.'
  );
  const [rawPathStatus, setRawPathStatus] = useState<PathSafetyStatus>('unknown');

  // Goal Task Management
  const [currentGoal, setCurrentGoal] = useState<GoalTask | null>(null);
  const [isCameraReady, setIsCameraReady] = useState(false);
  const [reachGuidance, setReachGuidance] = useState<ReachGuidance | null>(null);

  // Spatial World Model (only populated from real detections)
  const [landmarks, setLandmarks] = useState<SpatialLandmark[]>([]);
  const [relationships, setRelationships] = useState<SpatialRelationship[]>([]);
  const [currentRoom, setCurrentRoom] = useState<string>('Current Area');

  // Offline/degraded vision indicator

  // Inline inputs (never window.prompt)
  const [typedQuery, setTypedQuery] = useState('');
  const [showTextInput, setShowTextInput] = useState(false);
  const [showQuickFindInput, setShowQuickFindInput] = useState(false);
  const [quickFindValue, setQuickFindValue] = useState('');

  // Persistence state
  const [memories, setMemories] = useState<SentraMemoryItem[]>(() => {
    try {
      const stored = localStorage.getItem(MEMORY_STORAGE_KEY);
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });

  const [stats, setStats] = useState<SentraStats>(() => {
    try {
      const stored = localStorage.getItem(STATS_STORAGE_KEY);
      return stored ? { ...DEFAULT_STATS, ...JSON.parse(stored) } : DEFAULT_STATS;
    } catch {
      return DEFAULT_STATS;
    }
  });

  const [settings, setSettings] = useState<SentraSettings>(() => {
    try {
      const stored = localStorage.getItem(SETTINGS_STORAGE_KEY);
      return stored ? { ...DEFAULT_SETTINGS, ...JSON.parse(stored) } : DEFAULT_SETTINGS;
    } catch {
      return DEFAULT_SETTINGS;
    }
  });

  // Mutable refs for safe async loops & keyboard shortcuts without stale closures
  const isProcessingRef = useRef(isProcessing);
  isProcessingRef.current = isProcessing;
  const currentGoalRef = useRef(currentGoal);
  currentGoalRef.current = currentGoal;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const memoriesRef = useRef(memories);
  memoriesRef.current = memories;
  const isCameraReadyRef = useRef(isCameraReady);
  isCameraReadyRef.current = isCameraReady;
  const historyRef = useRef<Array<{ role: 'user' | 'assistant'; text: string }>>([]);

  // Sync audio mute & volume config and reactive speaking state
  useEffect(() => {
    setAudioConfig({
      muted: settings.voiceMuted,
      volume: settings.voiceVolume,
    });
  }, [settings.voiceMuted, settings.voiceVolume]);

  useEffect(() => {
    return subscribeSpeakingState(setIsAudioSpeaking);
  }, []);

  // Load persisted SQLite memories on mount
  useEffect(() => {
    let active = true;
    fetchMemories()
      .then((serverMemories) => {
        if (!active) return;
        setMemories(previous => {
          const merged = new Map(previous.map(item => [item.id, item]));
          for (const item of serverMemories) merged.set(item.id, item);
          const result = Array.from(merged.values()).sort((a, b) => b.timestamp - a.timestamp);
          try { localStorage.setItem(MEMORY_STORAGE_KEY, JSON.stringify(result)); } catch {}
          return result;
        });
      })
      .catch((err) => {
        if (!active) return;
        setLastAppError(`Memory sync fallback: ${err?.message || 'Unable to reach /api/memories'}`);
      });
    return () => {
      active = false;
    };
  }, []);

  // Sync Firebase user account profile & merge Cloud Firestore memories on sign-in
  useEffect(() => {
    if (!firebase.authReady || !firebase.user) return;
    firebase.syncProfile(settingsRef.current, liveVoicePersona).catch(() => {});
  }, [firebase.authReady, firebase.user, liveVoicePersona, firebase.syncProfile]);

  useEffect(() => {
    if (!firebase.user || firebase.firestoreMemories.length === 0) return;
    setMemories((prev) => {
      const byId = new Map<string, SentraMemoryItem>();
      for (const item of firebase.firestoreMemories) byId.set(item.id, item);
      for (const item of prev) {
        if (!byId.has(item.id)) byId.set(item.id, item);
      }
      const merged = Array.from(byId.values()).sort((a, b) => b.timestamp - a.timestamp);
      try {
        localStorage.setItem(MEMORY_STORAGE_KEY, JSON.stringify(merged));
      } catch {}
      return merged;
    });
  }, [firebase.user, firebase.firestoreMemories]);

  // Periodic tick to evaluate detection staleness
  useEffect(() => {
    if (!detectionTimestamp) return;
    const timer = setInterval(() => setNowTick(Date.now()), 3000);
    return () => clearInterval(timer);
  }, [detectionTimestamp]);

  const detectionStale = useMemo(() => {
    if (!detectionTimestamp) return false;
    if (!isCameraReady) return true;
    return nowTick - detectionTimestamp > 15000;
  }, [detectionTimestamp, isCameraReady, nowTick]);

  const saveMemoriesLocally = useCallback((items: SentraMemoryItem[]) => {
    setMemories(items);
    try {
      localStorage.setItem(MEMORY_STORAGE_KEY, JSON.stringify(items));
    } catch {}
  }, []);

  const updateStats = useCallback((updater: (prev: SentraStats) => SentraStats) => {
    setStats((prev) => {
      const updated = updater(prev);
      try {
        localStorage.setItem(STATS_STORAGE_KEY, JSON.stringify(updated));
      } catch {}
      return updated;
    });
  }, []);

  const updateSettings = useCallback((next: SentraSettings) => {
    setSettings(next);
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
    } catch {}
  }, []);

  const [audioOwnership, setAudioOwnership] = useState<'browser' | 'wearable' | 'test'>('wearable');
  const audioOwnershipRef = useRef(audioOwnership);
  audioOwnershipRef.current = audioOwnership;

  // Device Telemetry & Analytics Gateway Hook (SSE + fallback polling)
  const handleAudioOwnershipChange = useCallback(async (mode: 'browser' | 'wearable' | 'test') => {
    setAudioOwnership(mode);
    try {
      let token: string | undefined;
      try {
        token = sessionStorage.getItem('sentra.operator.token') || undefined;
      } catch {}
      await updateAudioOwnership(mode, token);
    } catch {}
  }, []);

  const handleWearableVoiceTurn = useCallback((turn: any) => {
    if (turn.transcript) {
      setSpokenTranscript(turn.transcript);
    }
    if (turn.spokenResponse) {
      setAssistantResponse(turn.spokenResponse);
    }
  }, []);

  const handleWearableGoalUpdate = useCallback((update: { deviceId: string; goal: GoalTask | null }) => {
    if (!settingsRef.current.selectedWearableDeviceId ||
        update.deviceId === settingsRef.current.selectedWearableDeviceId) {
      setCurrentGoal(update.goal);
    }
  }, []);

  const {
    devices,
    activeDevice,
    sseConnected,
    telemetryError,
    analytics,
    analyticsRange,
    setAnalyticsRange,
    includeSimulatedAnalytics,
    setIncludeSimulatedAnalytics,
    refreshAnalytics,
  } = useDeviceTelemetry({
    selectedDeviceId: settings.selectedWearableDeviceId,
    onVoiceTurn: handleWearableVoiceTurn,
    onGoalUpdate: handleWearableGoalUpdate,
  });

  const activeDeviceRef = useRef(activeDevice);
  activeDeviceRef.current = activeDevice;

  // Clear stale vision/sensor hazard automatically if device disconnects, telemetry goes stale, or ToF recovers cleanly
  useEffect(() => {
    if (
      !activeHazard ||
      (activeHazard.source !== 'sensor_hardware' && activeHazard.source !== 'sensor_simulator')
    ) {
      return;
    }
    const fusion = evaluateSensorFusion(activeDevice);
    if (!fusion.deviceConnected || fusion.forwardStatus !== 'valid') {
      setActiveHazard(null);
      return;
    }
    const fwd = fusion.forwardDistanceCm;
    const down = activeDevice?.sensors.downwardDistanceMm ?? null;
    const criticalCm = activeDevice?.runtimeConfig?.proximityCriticalCm ?? 45;
    if ((fwd == null || fwd >= criticalCm) && (down == null || down <= 200)) {
      setActiveHazard(null);
    }
  }, [activeDevice, activeHazard]);

  // Hardware-level alerts can NEVER be overridden to safe by vision status
  const effectivePathStatus: PathSafetyStatus = useMemo(() => {
    if (activeHazard?.severity === 'critical' && activeHazard.source === 'sensor_hardware') {
      return 'confirmed_sensor_alert';
    }
    if (!isCameraReady && rawPathStatus === 'observation_available') {
      return 'observation_unavailable';
    }
    return rawPathStatus;
  }, [activeHazard, isCameraReady, rawPathStatus]);

  // Memory CRUD wired to SQLite backend + Cloud Firestore when authenticated
  const handleAddMemory = useCallback(
    async (label: string, note: string, room?: string) => {
      const heading = cameraRef.current?.heading ?? activeDeviceRef.current?.sensors.imu?.heading ?? null;
      try {
        const created = await createMemory({
          label,
          note,
          room: room || currentRoom,
          heading,
          source: 'user_manual',
        });
        saveMemoriesLocally([created, ...memoriesRef.current]);
        if (firebase.user) {
          firebase
            .saveMemory({
              id: created.id,
              label: created.label,
              note: created.note,
              room: created.room,
              source: created.source,
            })
            .catch(() => {});
        }
      } catch (err: any) {
        const localFallback: SentraMemoryItem = {
          id: `mem-${Date.now()}`,
          label,
          note,
          room: room || currentRoom,
          at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          timestamp: Date.now(),
          heading,
          source: 'user_manual',
        };
        saveMemoriesLocally([localFallback, ...memoriesRef.current]);
        if (firebase.user) {
          firebase
            .saveMemory({
              id: localFallback.id,
              label: localFallback.label,
              note: localFallback.note,
              room: localFallback.room,
              source: localFallback.source,
            })
            .catch(() => {});
        } else {
          setLastAppError(`Memory saved locally (server sync failed): ${err?.message || 'unknown'}`);
        }
      }
    },
    [currentRoom, saveMemoriesLocally, firebase]
  );

  const handleDeleteMemory = useCallback(
    async (id: string) => {
      saveMemoriesLocally(memoriesRef.current.filter((m) => m.id !== id));
      try {
        await deleteMemory(id);
      } catch (err: any) {
        setLastAppError(`Memory delete sync error: ${err?.message || 'unknown'}`);
      }
      if (firebase.user) {
        firebase.removeMemory(id).catch(() => {});
      }
    },
    [saveMemoriesLocally, firebase]
  );

  const handleClearMemories = useCallback(async () => {
    const existingIds = memoriesRef.current.map((m) => m.id);
    saveMemoriesLocally([]);
    try {
      await clearAllMemories();
    } catch (err: any) {
      setLastAppError(`Memory clear sync error: ${err?.message || 'unknown'}`);
    }
    if (firebase.user) {
      Promise.all(existingIds.map((id) => firebase.removeMemory(id))).catch(() => {});
    }
  }, [saveMemoriesLocally, firebase]);

  const analyzeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      analyzeAbortRef.current?.abort();
    };
  }, []);

  // Core Multimodal Analysis Pipeline
  const executeAnalysis = useCallback(
    async (
      mode: SentraMode,
      query = '',
      goalTargetOverride?: string | null,
      operationOverride?: SentraOperation,
      silent = false
    ): Promise<boolean> => {
      if (isProcessingRef.current) return false;
      isProcessingRef.current = true;
      setIsProcessing(true);
      const startTime = performance.now();

      const curSettings = settingsRef.current;
      const curGoal = currentGoalRef.current;
      const curMemories = memoriesRef.current;
      const curDevice = activeDeviceRef.current;

      if (!silent && curSettings.audioFeedback) {
        playChime('capture');
      }

      const snapshot = (await cameraRef.current?.captureSnapshot()) || {
        dataUrl: null,
        quality: null,
        width: 0,
        height: 0,
        timestamp: null,
        source: curSettings.cameraSource,
      };

      const sensorsSummary = cameraRef.current?.getSensorsSummary() || '';
      const heading = cameraRef.current?.heading ?? curDevice?.sensors.imu?.heading ?? null;
      const activeGoalTarget =
        goalTargetOverride !== undefined ? goalTargetOverride : curGoal?.targetObject ?? null;

      const inferredOp: SentraOperation =
        operationOverride ??
        (query
          ? parseVoiceIntent(query).operation
          : mode === 'find' || mode === 'navigate'
          ? 'object_query'
          : 'scene_analysis');

      analyzeAbortRef.current?.abort();
      const abortController = new AbortController();
      analyzeAbortRef.current = abortController;

      try {
        const data = await analyzeSentraObservation(
          {
            mode,
            operation: inferredOp,
            query,
            image: snapshot.dataUrl,
            imageTimestamp: snapshot.timestamp,
            imageDimensions:
              snapshot.width > 0 && snapshot.height > 0
                ? { width: snapshot.width, height: snapshot.height }
                : null,
            sensors: sensorsSummary,
            goal: activeGoalTarget,
            memory: curMemories.slice(-30),
            history: historyRef.current.slice(-6),
            heading,
            useWearableFrame: curSettings.cameraSource === 'esp32_camera',
            wearableDeviceId: curSettings.selectedWearableDeviceId,
          },
          abortController.signal
        );

        isProcessingRef.current = false;
        setIsProcessing(false);

        const latency = performance.now() - startTime;
        updateStats((s) => ({
          ...s,
          calls: s.calls + 1,
          totalMs: s.totalMs + latency,
        }));

        if (data.status !== 'ok' || data.errorCode) {
          if (data.errorMessage) {
            setLastAppError(`${data.errorCode || 'ANALYSIS_ERROR'}: ${data.errorMessage}`);
          }

          const spoken = data.spokenResponse || data.text || 'Unable to analyze scene right now.';

          if (data.pathStatus) {
            setRawPathStatus(data.pathStatus);
          }

          if (!silent) {
            setAssistantResponse(spoken);
            speakText(spoken, curSettings.speechRate);
          }
          return false;
        }

        // Successful Gemini analysis
        setLastAppError(null);

        const frameTs = data.frameTimestamp || snapshot.timestamp || Date.now();
        let spoken = data.spokenResponse || data.text || 'Observation complete.';

        if (snapshot.dataUrl || (curSettings.cameraSource === 'esp32_camera' && data.frameTimestamp)) {
          const stampedDetections: DetectedObject[] = (data.detectedObjects || []).map((obj) => ({
            ...obj,
            frameTimestamp: frameTs,
            sourceWidth: snapshot.width || undefined,
            sourceHeight: snapshot.height || undefined,
          }));
          setDetectedObjects(stampedDetections);
          setDetectionTimestamp(frameTs);
        }

        if (data.sceneDescription) {
          setSceneDescription(data.sceneDescription);
        }
        if (data.pathStatus) {
          setRawPathStatus(data.pathStatus);
        }
        setActivePerceptionPrompt(data.activePerceptionRequest || null);

        // Update Spatial Landmarks from verified visible detections when heading is known
        if (heading != null && data.detectedObjects && data.detectedObjects.length > 0) {
          const landmarkObjects = data.detectedObjects.filter(
            (o) => isLandmarkable(o.label) || o.isTargetGoal
          );
          if (landmarkObjects.length > 0) {
            setLandmarks((prev) => {
              const updated = [...prev];
              for (const obj of landmarkObjects) {
                const distText =
                  obj.relativeDistance === 'arm_reach'
                    ? 'Arm reach'
                    : obj.relativeDistance === 'near'
                    ? '1 step ahead'
                    : obj.relativeDistance === 'mid'
                    ? '3 steps ahead'
                    : '4 steps ahead';
                const existingIdx = updated.findIndex(
                  (l) => l.name.toLowerCase() === obj.label.toLowerCase()
                );
                const lmItem: SpatialLandmark = {
                  id: existingIdx >= 0 ? updated[existingIdx].id : `lm-${Date.now()}-${obj.id}`,
                  name: obj.label,
                  heading,
                  distanceEst: distText,
                  room: currentRoom,
                  lastSeenAt: frameTs,
                  verified: true,
                };
                if (existingIdx >= 0) {
                  updated[existingIdx] = lmItem;
                } else {
                  updated.push(lmItem);
                }
              }
              return updated.slice(-24);
            });
          }
        }

        // Reach guidance
        if (data.reachGuidance && data.reachGuidance.active) {
          setReachGuidance(data.reachGuidance);
          if (curSettings.reachGuidanceEnabled && !data.hazard) {
            spoken = `${spoken} ${data.reachGuidance.handInstruction}`.trim();
            if (!silent && curSettings.audioFeedback) playChime('found');
          }
        } else {
          setReachGuidance(null);
        }

        // Vision hazard alert (never overrides hardware sensor alert already present)
        const hasActiveHardwareHazard =
          activeHazard?.severity === 'critical' && activeHazard.source === 'sensor_hardware';
        if (data.hazard && !hasActiveHardwareHazard) {
          setActiveHazard({ ...data.hazard, source: 'vision_ai', timestamp: Date.now() });
          updateStats((s) => ({ ...s, hazards: s.hazards + 1 }));
        } else if (!data.hazard && !hasActiveHardwareHazard) {
          setActiveHazard(null);
        }

        // Explicit remember command -> persist to SQLite & Cloud Firestore
        if (mode === 'remember' && data.rememberedData) {
          try {
            const saved = await createMemory({
              label: data.rememberedData.label || 'Saved Location',
              note: data.rememberedData.note || spoken,
              room: data.rememberedData.room || currentRoom,
              heading,
              source: 'live_verified',
            });
            if (saved.room) setCurrentRoom(saved.room);
            saveMemoriesLocally([saved, ...memoriesRef.current]);
            if (firebase.user) {
              firebase.saveMemory(saved).catch(() => {});
            }
            spoken = `Saved to memory: ${saved.label}.`;
          } catch {
            const localItem: SentraMemoryItem = {
              id: `mem-${Date.now()}`,
              label: data.rememberedData.label || 'Saved Location',
              note: data.rememberedData.note || spoken,
              room: data.rememberedData.room || currentRoom,
              at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              timestamp: Date.now(),
              heading,
              source: 'live_verified',
            };
            saveMemoriesLocally([localItem, ...memoriesRef.current]);
            if (firebase.user) {
              firebase.saveMemory(localItem).catch(() => {});
            }
            spoken = `Saved to memory: ${localItem.label}.`;
          }
        }

        // Goal verification & step tracking
        if ((mode === 'find' || mode === 'navigate') && curGoal) {
          if (data.foundTarget) {
            const targetObj = data.detectedObjects?.find(
              (o) =>
                o.isTargetGoal ||
                (activeGoalTarget && o.label.toLowerCase().includes(activeGoalTarget.toLowerCase()))
            );
            const verifiedStep: VerificationStep = {
              id: `step-${Date.now()}`,
              timestamp: Date.now(),
              stepName: 'Visual Confirmation',
              note: spoken,
              state: 'completed',
              outcome: 'success',
              actionCategory: 'completed',
              heading,
              clockPosition: targetObj?.clockPosition || "12 o'clock",
              confidence: targetObj?.confidence,
            };

            setCurrentGoal((prev) =>
              prev
                ? {
                    ...prev,
                    state: 'completed',
                    confidence: targetObj?.confidence ?? null,
                    updatedAt: Date.now(),
                    history: [
                      ...prev.history,
                      { timestamp: Date.now(), note: 'Verified in camera view.', state: 'completed' },
                    ],
                    verificationSteps: [...prev.verificationSteps, verifiedStep],
                  }
                : null
            );

            updateStats((s) => ({ ...s, findsDone: s.findsDone + 1 }));
            if (!silent && curSettings.audioFeedback) playChime('found');

            if (activeGoalTarget) {
              try {
                const autoSaved = await createMemory({
                  label: `${activeGoalTarget} seen`,
                  note: spoken,
                  room: currentRoom,
                  heading,
                  source: 'live_verified',
                });
                saveMemoriesLocally([autoSaved, ...memoriesRef.current]);
              } catch {}
            }
          } else if (data.activePerceptionRequest) {
            const directiveStep: VerificationStep = {
              id: `step-${Date.now()}`,
              timestamp: Date.now(),
              stepName: 'Re-aim Advisory',
              note: data.activePerceptionRequest,
              state: 'need_observation',
              outcome: 're_aim_needed',
              actionCategory: 'active',
              heading,
            };

            setCurrentGoal((prev) =>
              prev
                ? {
                    ...prev,
                    state: 'need_observation',
                    requiredObservation: data.activePerceptionRequest,
                    updatedAt: Date.now(),
                    history: [
                      ...prev.history,
                      {
                        timestamp: Date.now(),
                        note: `Re-aim requested: ${data.activePerceptionRequest}`,
                        state: 'need_observation',
                      },
                    ],
                    verificationSteps: [...prev.verificationSteps, directiveStep],
                  }
                : null
            );
          } else {
            const scanStep: VerificationStep = {
              id: `step-${Date.now()}`,
              timestamp: Date.now(),
              stepName: 'Observation Scan',
              note: spoken || 'Target not yet visible in analyzed frame.',
              state: 'active',
              outcome: 'attempted',
              actionCategory: 'attempted',
              heading,
            };
            setCurrentGoal((prev) =>
              prev
                ? {
                    ...prev,
                    updatedAt: Date.now(),
                    verificationSteps: [...prev.verificationSteps, scanStep],
                  }
                : null
            );
          }
        }

        // Spatial relationships observed together
        if (data.spatialRelations && data.spatialRelations.length > 0) {
          const validRels: SpatialRelationship[] = data.spatialRelations.map((sr, i) => ({
            id: `rel-${Date.now()}-${i}`,
            subject: sr.subject,
            relation: sr.relation as SpatialRelationship['relation'],
            object: sr.object,
            timestamp: Date.now(),
            verifiedLive: true,
          }));
          setRelationships((prev) => [...prev, ...validRels].slice(-18));
        }

        if (query) {
          historyRef.current.push({ role: 'user', text: query });
        }
        historyRef.current.push({ role: 'assistant', text: spoken });
        if (historyRef.current.length > 20) {
          historyRef.current = historyRef.current.slice(-20);
        }

        if (!silent) {
          setAssistantResponse(spoken);
          if (audioOwnershipRef.current !== 'wearable' || !activeDeviceRef.current?.connected) {
            speakText(spoken, curSettings.speechRate);
          }
        }
        return true;
      } catch (err: any) {
        isProcessingRef.current = false;
        setIsProcessing(false);
        if (err?.name === 'AbortError') {
          return false;
        }
        setLastAppError(`Analysis request error: ${err?.message || 'Network failure'}`);
        if (!silent) {
          const message = 'AI visual analysis could not connect. Please try again later.';
          setAssistantResponse(message);
          speakText(message, curSettings.speechRate);
        }
        return false;
      }
    },
    [activeHazard, currentRoom, saveMemoriesLocally, updateStats]
  );

  // Handle incoming user voice or text query
  const handleUserQuery = useCallback(
    async (queryText: string, silent = false) => {
      const trimmed = queryText.trim();
      if (!trimmed) return;
      setSpokenTranscript(trimmed);

      if (/\b(stop|cancel|never mind|pause|be quiet|stop talking|stop speaking)\b/i.test(trimmed)) {
        setCurrentGoal(null);
        stopSpeaking();
        setAssistantResponse('Task and voice output stopped.');
        if (settingsRef.current.audioFeedback) {
          playChime('stop_listen');
        }
        return;
      }

      const intent = parseVoiceIntent(trimmed);

      if ((intent.mode === 'find' || intent.mode === 'navigate') && intent.goal) {
        const heading = cameraRef.current?.heading ?? activeDeviceRef.current?.sensors.imu?.heading ?? null;
        const initialStep: VerificationStep = {
          id: `step-${Date.now()}-1`,
          timestamp: Date.now(),
          stepName: 'Search Initiated',
          note: `Goal set for "${intent.goal}"${heading != null ? ` at heading ${Math.round(heading)}°` : ''}.`,
          state: 'active',
          outcome: 'pending',
          actionCategory: 'active',
          heading,
        };

        const newGoal: GoalTask = {
          id: String(Date.now()),
          intent: trimmed,
          targetObject: intent.goal,
          state: 'active',
          confidence: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          history: [
            { timestamp: Date.now(), note: `Initiated ${intent.mode} for ${intent.goal}`, state: 'active' },
          ],
          verificationSteps: [initialStep],
        };
        setCurrentGoal(newGoal);
        currentGoalRef.current = newGoal;
        updateStats((s) => ({ ...s, findsStarted: s.findsStarted + 1 }));
        await executeAnalysis(intent.mode, trimmed, intent.goal, intent.operation, silent);
        return;
      }

      await executeAnalysis(intent.mode, trimmed, currentGoalRef.current?.targetObject, intent.operation, silent);
    },
    [executeAnalysis, updateStats]
  );

  const handleVoiceInterrupt = useCallback(() => {
    stopSpeaking();
  }, []);

  const handleWakeWordEnabledChange = useCallback(
    (enabled: boolean) => {
      updateSettings({ ...settingsRef.current, wakeWordEnabled: enabled });
    },
    [updateSettings]
  );

  const liveVoiceConnectRef = useRef<(() => Promise<void>) | null>(null);
  const liveVoiceStatusRef = useRef<string>('idle');

  const handleWakeDetected = useCallback(() => {
    stopSpeaking();
    if (liveVoiceStatusRef.current === 'connected' || liveVoiceStatusRef.current === 'connecting') {
      return;
    }
    void liveVoiceConnectRef.current?.();
  }, []);

  const voice = useVoiceAssistant({
    wakeWordEnabled: settings.wakeWordEnabled,
    onWakeWordEnabledChange: handleWakeWordEnabledChange,
    audioFeedback: settings.audioFeedback,
    isProcessing,
    isSpeaking: isAudioSpeaking,
    onCommand: handleUserQuery,
    onWakeDetected: handleWakeDetected,
    onInterrupt: handleVoiceInterrupt,
    onUnsupportedFallback: () => setShowTextInput(true),
  });

  const navigationEngineRef = useRef<PersistentNavigationEngine | null>(null);
  if (!navigationEngineRef.current) {
    navigationEngineRef.current = new PersistentNavigationEngine();
  }
  const failSafeRef = useRef<FailSafeManager | null>(null);
  if (!failSafeRef.current) {
    failSafeRef.current = new FailSafeManager(15000);
  }
  const [navSnapshot, setNavSnapshot] = useState<NavigationSnapshot>(() =>
    navigationEngineRef.current!.getSnapshot()
  );
  const [failSafeStatus, setFailSafeStatus] = useState<FailSafeEvaluation | null>(null);
  const [frameStreamStats, setFrameStreamStats] = useState<CameraStreamStats | null>(null);

  const liveVoiceStopPlaybackRef = useRef<(() => void) | null>(null);
  const sendNavControlRef = useRef<
    ((action: 'pause' | 'resume' | 'cancel', reason?: string) => boolean) | null
  >(null);
  const latestBrowserFrameAtRef = useRef<number | null>(null);
  const obstacleAlertLatchedRef = useRef(false);
  const liveVoiceWasConnectedRef = useRef(false);
  const hardwareWasConnectedRef = useRef(false);
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;

  const priorityAudioRef = useRef<PriorityAudioManager | null>(null);
  if (!priorityAudioRef.current) {
    priorityAudioRef.current = new PriorityAudioManager({
      interruptGeminiAudio: () => liveVoiceStopPlaybackRef.current?.(),
      onDispatched: (req, result) => {
        researchLogger.record({
          recordedAtMs: req.now ?? Date.now(),
          eventType: 'audio_warning',
          sensorTimestampMs: activeDeviceRef.current?.lastTelemetryAt ?? null,
          cameraFrameAgeMs: activeDeviceRef.current?.frameAgeMs ?? null,
          hazardDetectionLatencyMs: null,
          audioWarningLatencyMs: result.latencyMs,
          falseAlert: false,
          navigationInterruption: req.priority === 'emergency' || req.priority === 'safety',
          navigationState: navigationEngineRef.current?.getSnapshot().state ?? null,
          notes: `[${req.priority}] ${req.text}`,
        });
      },
    });
  }

  useEffect(() => {
    const nav = navigationEngineRef.current;
    if (!nav) return;
    setNavSnapshot(nav.getSnapshot());
    return nav.subscribe((snap, transition) => {
      setNavSnapshot(snap);
      if (transition) {
        const isInterruption =
          transition.to === 'HAZARD_STOP' ||
          transition.to === 'PAUSED' ||
          (transition.from === 'NAVIGATING' && transition.to === 'REASSESSING');
        researchLogger.record({
          recordedAtMs: transition.timestamp,
          eventType: isInterruption ? 'navigation_interruption' : 'sensor_tick',
          sensorTimestampMs: activeDeviceRef.current?.lastTelemetryAt ?? null,
          cameraFrameAgeMs: activeDeviceRef.current?.frameAgeMs ?? null,
          hazardDetectionLatencyMs: null,
          audioWarningLatencyMs: null,
          falseAlert: false,
          navigationInterruption: isInterruption,
          navigationState: snap.state,
          notes: `${transition.from} -> ${transition.to}: ${transition.reason}`,
        });
      }
    });
  }, []);

  const liveVoice = useGeminiLiveVoice({
    memories,
    deviceId: settings.selectedWearableDeviceId,
    cameraSource: settings.cameraSource,
    voiceName: liveVoicePersona,
    muted: settings.voiceMuted,
    volume: settings.voiceVolume,
    captureBrowserSnapshot: async () => {
      const snap = await cameraRef.current?.captureSnapshot();
      return { dataUrl: snap?.dataUrl ?? null, timestamp: snap?.timestamp ?? null };
    },
    onFrameCaptured: (timestampMs) => {
      latestBrowserFrameAtRef.current = timestampMs;
    },
    onFrameStatsChange: (stats) => {
      setFrameStreamStats(stats);
    },
    onMemorySaved: (item) => {
      saveMemoriesLocally([item, ...memoriesRef.current.filter((m) => m.id !== item.id)]);
      if (firebase.user) {
        firebase.saveMemory(item).catch(() => {});
      }
    },
    onNavigationEvent: (evt) => {
      const nav = navigationEngineRef.current;
      if (!nav) return;
      const evtName = String(evt.event || '').toUpperCase();
      if (evtName === 'STARTED' && evt.destination) {
        nav.startNavigation(evt.destination);
      } else if (evtName === 'PAUSED') {
        nav.pause(evt.reason || 'Paused');
      } else if (evtName === 'HAZARD_STOP') {
        nav.updatePerception({
          hazardLevel: 'critical',
          hazardReason: evt.reason || 'Obstacle detected',
          visualFresh: false,
          frameTimestamp: null,
          allowDirectionalGuidance: false,
        });
      } else if (evtName === 'REASSESSING') {
        if (nav.getSnapshot().state === 'IDLE' && evt.destination) {
          nav.startNavigation(evt.destination);
        } else {
          nav.resume();
        }
      } else if (evtName === 'NAVIGATING') {
        const snap = nav.getSnapshot();
        const ts = Date.now();
        if (snap.state === 'IDLE' && evt.destination) {
          nav.startNavigation(evt.destination, ts);
        }
        nav.updatePerception({
          now: ts,
          hazardLevel: 'none_detected',
          visualFresh: true,
          frameTimestamp: ts,
          allowDirectionalGuidance: true,
        });
      } else if (evtName === 'ARRIVED') {
        nav.markArrived();
      } else if (evtName === 'CANCELLED') {
        nav.cancel();
      }
    },
    onHardwareEvent: (evt) => {
      if (evt.event === 'PROXIMITY_CRITICAL') {
        const now = Date.now();
        const distText =
          typeof evt.distanceCm === 'number' && Number.isFinite(evt.distanceCm)
            ? `${Math.round(evt.distanceCm)} centimeters`
            : 'close range';
        const nav = navigationEngineRef.current;
        const preSnap = nav?.getSnapshot();
        const isGuiding = Boolean(
          evt.activeDestination ||
            (preSnap && preSnap.state !== 'IDLE' && preSnap.state !== 'ARRIVED')
        );
        const navSnap = nav?.updatePerception({
          now,
          hazardLevel: 'critical',
          hazardReason: `Obstacle at ${distText}`,
          visualFresh: false,
          frameTimestamp: null,
          allowDirectionalGuidance: false,
        });
        let audioResult;
        if (isGuiding && !obstacleAlertLatchedRef.current) {
          obstacleAlertLatchedRef.current = true;
          audioResult = priorityAudioRef.current?.dispatch({
            text: `Stop! Obstacle ahead at ${distText}.`,
            priority: 'emergency',
            dedupeKey: 'live-proximity-critical',
            cooldownMs: 10000,
            playLocalChime: true,
            now,
          });
        }
        researchLogger.record({
          recordedAtMs: now,
          eventType: 'hazard_detected',
          sensorTimestampMs: activeDeviceRef.current?.lastTelemetryAt ?? null,
          cameraFrameAgeMs: activeDeviceRef.current?.frameAgeMs ?? null,
          hazardDetectionLatencyMs:
            activeDeviceRef.current?.lastTelemetryAt != null
              ? Math.max(0, now - activeDeviceRef.current.lastTelemetryAt)
              : null,
          audioWarningLatencyMs: audioResult?.latencyMs ?? null,
          falseAlert: false,
          navigationInterruption: isGuiding,
          navigationState: navSnap?.state ?? null,
          notes: `PROXIMITY_CRITICAL at ${distText}`,
        });
      }
    },
    onTurnComplete: ({ userTranscript, assistantTranscript }) => {
      if (userTranscript) setSpokenTranscript(userTranscript);
      setAssistantResponse(assistantTranscript);
      if (firebase.user) {
        firebase
          .logLiveConversationTurn({
            sessionId: `live-${Date.now()}`,
            deviceId: activeDeviceRef.current?.deviceId || settingsRef.current.selectedWearableDeviceId,
            model: 'gemini-3.8-live',
            userTranscript,
            assistantTranscript,
            forwardDistanceCm: evaluateSensorFusion(activeDeviceRef.current).forwardDistanceCm,
          })
          .catch(() => {});
      }
    },
  });

  liveVoiceStopPlaybackRef.current = liveVoice.stopPlaybackQueue;
  sendNavControlRef.current = liveVoice.sendNavigationControl;
  liveVoiceConnectRef.current = liveVoice.connect;
  liveVoiceStatusRef.current = liveVoice.status;

  useEffect(() => {
    if (liveVoice.status === 'connected') {
      liveVoiceWasConnectedRef.current = true;
    }
  }, [liveVoice.status]);

  useEffect(() => {
    if (activeDevice?.connected) {
      hardwareWasConnectedRef.current = true;
    }
  }, [activeDevice?.connected]);

  // Continuous 1-second closed-loop fail-safe, navigation state sync, and local proximity fallback
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now();
      const nav = navigationEngineRef.current;
      const failSafe = failSafeRef.current;
      if (!nav || !failSafe) return;

      const dev = activeDeviceRef.current;
      const fusion = evaluateSensorFusion(dev, now);
      const source = settingsRef.current.cameraSource;

      let effectiveCameraStatus = fusion.cameraStatus;
      let effectiveFrameAgeMs: number | null = dev?.frameAgeMs ?? null;
      let latestFrameTimestamp: number | null = dev?.frameTimestamp ?? null;

      if (source === 'browser_camera') {
        const latestAt = latestBrowserFrameAtRef.current;
        if (!isCameraReadyRef.current) {
          effectiveCameraStatus = 'unavailable';
          effectiveFrameAgeMs = null;
          latestFrameTimestamp = null;
        } else if (latestAt !== null) {
          const age = Math.max(0, now - latestAt);
          effectiveFrameAgeMs = age;
          effectiveCameraStatus = age <= 4000 ? 'valid' : 'stale';
          latestFrameTimestamp = latestAt;
        } else {
          // Camera active in browser; allow local perception confidence until frame stream stamps arrive
          effectiveCameraStatus = 'valid';
          effectiveFrameAgeMs = 0;
          latestFrameTimestamp = now;
        }
      }

      const effectiveFusion = {
        ...fusion,
        cameraStatus: effectiveCameraStatus,
      };

      const confidence = evaluatePerceptionConfidence({
        fusion: effectiveFusion,
        frameAgeMs: effectiveFrameAgeMs,
        maxFreshFrameAgeMs: 4000,
      });

      const currentNavState = nav.getSnapshot().state;
      const isNavigating = currentNavState !== 'IDLE' && currentNavState !== 'ARRIVED';
      const sessionActive = isNavigating || liveVoiceWasConnectedRef.current;

      let fsSuspend = false;
      let fsReason: string | null = null;

      if (sessionActive) {
        const fsEval = failSafe.evaluate(
          {
            networkOnline: isOnlineRef.current,
            deviceConnected: Boolean(dev?.connected),
            fusion: effectiveFusion,
            geminiSessionConnected: liveVoiceStatusRef.current === 'connected',
            audioOutputAvailable:
              !settingsRef.current.voiceMuted && settingsRef.current.voiceVolume > 0.01,
            requireWearableSensors:
              source === 'esp32_camera' || hardwareWasConnectedRef.current,
          },
          now
        );

        fsSuspend = fsEval.suspendNavigation;
        fsReason = fsEval.announcement;

        setFailSafeStatus((prev) => {
          const prevKey = prev ? prev.activeFaults.join(',') : '';
          const nextKey = fsEval.activeFaults.join(',');
          if (
            prev &&
            prev.degraded === fsEval.degraded &&
            prev.suspendNavigation === fsEval.suspendNavigation &&
            prev.localProximityWarningsAvailable === fsEval.localProximityWarningsAvailable &&
            prevKey === nextKey
          ) {
            return prev;
          }
          return fsEval;
        });

        if (fsEval.degraded && fsEval.announcement) {
          const audioResult = isNavigating
            ? priorityAudioRef.current?.dispatch({
                text: fsEval.announcement,
                priority: 'safety',
                dedupeKey: `failsafe:${fsEval.activeFaults.join(',')}`,
                cooldownMs: 15000,
                now,
              })
            : undefined;
          researchLogger.record({
            recordedAtMs: now,
            eventType: 'fail_safe_triggered',
            sensorTimestampMs: dev?.lastTelemetryAt ?? null,
            cameraFrameAgeMs: effectiveFrameAgeMs,
            hazardDetectionLatencyMs: null,
            audioWarningLatencyMs: audioResult?.latencyMs ?? null,
            falseAlert: false,
            navigationInterruption: fsEval.suspendNavigation && isNavigating,
            navigationState: currentNavState,
            notes: `Faults=[${fsEval.activeFaults.join(',')}] ${fsEval.announcement}`,
          });

          if (
            fsEval.suspendNavigation &&
            (currentNavState === 'NAVIGATING' || currentNavState === 'REASSESSING')
          ) {
            sendNavControlRef.current?.('pause', fsEval.announcement);
          }
        }
      } else {
        failSafe.reset();
        setFailSafeStatus((prev) => (prev === null ? prev : null));
      }

      const criticalClearThreshold = (dev?.runtimeConfig?.proximityCriticalCm ?? 45) + 15;
      if (
        !isNavigating ||
        !fusion.deviceConnected ||
        fusion.forwardStatus !== 'valid' ||
        (fusion.forwardObstruction !== 'critical' &&
          (fusion.forwardDistanceCm === null ||
            fusion.forwardDistanceCm >= criticalClearThreshold))
      ) {
        obstacleAlertLatchedRef.current = false;
      }

      // Local proximity warning fallback whenever active navigation loses Gemini Live while wearable telemetry + audio remain available
      if (
        isNavigating &&
        liveVoiceStatusRef.current !== 'connected' &&
        fusion.deviceConnected &&
        fusion.forwardStatus === 'valid' &&
        fusion.forwardObstruction === 'critical' &&
        !obstacleAlertLatchedRef.current
      ) {
        obstacleAlertLatchedRef.current = true;
        const distText =
          fusion.forwardDistanceCm !== null
            ? `${Math.round(fusion.forwardDistanceCm)} centimeters`
            : 'close range';
        const audioResult = priorityAudioRef.current?.dispatch({
          text: `Stop! Obstacle ahead at ${distText}.`,
          priority: 'emergency',
          dedupeKey: 'local-proximity-critical',
          cooldownMs: 10000,
          playLocalChime: true,
          now,
        });
        if (audioResult?.dispatched) {
          researchLogger.record({
            recordedAtMs: now,
            eventType: 'hazard_detected',
            sensorTimestampMs: dev?.lastTelemetryAt ?? null,
            cameraFrameAgeMs: effectiveFrameAgeMs,
            hazardDetectionLatencyMs:
              dev?.lastTelemetryAt != null ? Math.max(0, now - dev.lastTelemetryAt) : null,
            audioWarningLatencyMs: audioResult.latencyMs,
            falseAlert: false,
            navigationInterruption: isNavigating,
            navigationState: currentNavState,
            notes: `Local fail-safe proximity alert at ${distText}`,
          });
        }
      }

      nav.updatePerception({
        now,
        hazardLevel: fusion.forwardObstruction,
        hazardReason:
          fusion.forwardObstruction === 'critical' && fusion.forwardDistanceCm !== null
            ? `Obstacle at ${Math.round(fusion.forwardDistanceCm)} cm`
            : null,
        visualFresh: effectiveCameraStatus === 'valid',
        frameTimestamp: latestFrameTimestamp,
        allowDirectionalGuidance: confidence.allowDirectionalGuidance,
        failSafeSuspended: fsSuspend,
        failSafeReason: fsReason,
      });
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const pendingLivePromptRef = useRef<string | null>(null);
  useEffect(() => {
    if (liveVoice.status === 'connected' && pendingLivePromptRef.current) {
      const prompt = pendingLivePromptRef.current;
      pendingLivePromptRef.current = null;
      liveVoice.sendTextTurn(prompt);
    }
  }, [liveVoice.status, liveVoice.sendTextTurn]);

  const sendViaGeminiLive = useCallback(
    async (prompt: string) => {
      const clean = prompt.trim();
      if (!clean) return;
      if (liveVoice.status === 'connected') {
        liveVoice.sendTextTurn(clean);
        return;
      }
      pendingLivePromptRef.current = clean;
      stopSpeaking();
      if (settingsRef.current.wakeWordEnabled) {
        voice.disableWakeWord();
      }
      if (liveVoice.status !== 'connecting') {
        await liveVoice.connect();
      }
    },
    [liveVoice, voice]
  );

  const handleToggleLiveVoice = useCallback(async () => {
    if (liveVoice.status === 'connected' || liveVoice.status === 'connecting') {
      liveVoiceWasConnectedRef.current = false;
      liveVoice.disconnect();
      return;
    }
    stopSpeaking();
    if (settingsRef.current.wakeWordEnabled) {
      voice.disableWakeWord();
    }
    await liveVoice.connect();
  }, [liveVoice, voice]);

  const handleToggleWakeWord = useCallback(
    async (nextEnabled: boolean) => {
      if (nextEnabled) {
        if (liveVoice.status === 'connected' || liveVoice.status === 'connecting') {
          liveVoice.disconnect();
        }
        await voice.enableWakeWord();
      } else {
        voice.disableWakeWord();
      }
    },
    [voice, liveVoice]
  );

  const [browserBattery, setBrowserBattery] = useState<BrowserBatterySnapshot>({
    supported: false,
    levelPercent: null,
    charging: null,
  });
  const batteryWarningTrackerRef = useRef<BatteryWarningTracker | null>(null);
  if (!batteryWarningTrackerRef.current) {
    batteryWarningTrackerRef.current = new BatteryWarningTracker();
  }
  const [batteryWarning, setBatteryWarning] = useState<{
    severity: 'low' | 'critical';
    message: string;
  } | null>(null);

  useEffect(() => {
    const navAny = navigator as Navigator & {
      getBattery?: () => Promise<{
        level: number;
        charging: boolean;
        addEventListener: (type: string, listener: () => void) => void;
        removeEventListener: (type: string, listener: () => void) => void;
      }>;
    };
    if (typeof navigator === 'undefined' || typeof navAny.getBattery !== 'function') {
      return;
    }
    let mounted = true;
    let batteryManager: Awaited<ReturnType<NonNullable<typeof navAny.getBattery>>> | null = null;
    const syncBattery = () => {
      if (!mounted || !batteryManager) return;
      setBrowserBattery({
        supported: true,
        levelPercent: Math.round(batteryManager.level * 100),
        charging: Boolean(batteryManager.charging),
      });
    };
    navAny
      .getBattery()
      .then((bm) => {
        if (!mounted) return;
        batteryManager = bm;
        syncBattery();
        bm.addEventListener('levelchange', syncBattery);
        bm.addEventListener('chargingchange', syncBattery);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      if (batteryManager) {
        batteryManager.removeEventListener('levelchange', syncBattery);
        batteryManager.removeEventListener('chargingchange', syncBattery);
      }
    };
  }, []);

  const batteryStatus = useMemo(
    () => resolveBatteryStatus(activeDevice, browserBattery),
    [activeDevice, browserBattery]
  );

  useEffect(() => {
    const tracker = batteryWarningTrackerRef.current;
    if (!tracker) return;
    const res = tracker.evaluateWarning(batteryStatus);
    if (res.shouldWarn && res.severity && res.message) {
      setBatteryWarning({ severity: res.severity, message: res.message });
      priorityAudioRef.current?.dispatch({
        text: res.message,
        priority: res.severity === 'critical' ? 'emergency' : 'safety',
        dedupeKey: `battery-warning-${res.severity}`,
        cooldownMs: 120000,
        playLocalChime: res.severity === 'critical',
      });
    } else if (
      batteryStatus.alertLevel === 'normal' ||
      batteryStatus.alertLevel === 'charging'
    ) {
      setBatteryWarning(null);
    }
  }, [batteryStatus]);

  // Derived header device status badge (strictly separated)
  const wearableBadge = !activeDevice || !activeDevice.connected
    ? {
        label: 'No Hardware',
        classes: 'bg-secondary text-muted-foreground border-border',
        Icon: Radio,
      }
    : activeDevice.sourceMode === 'simulator'
    ? {
        label: 'Simulator',
        classes: 'bg-accent/15 text-accent border-accent/40',
        Icon: FlaskConical,
      }
    : {
        label: 'Hardware Live',
        classes: 'bg-success/15 text-success border-success/40',
        Icon: Wifi,
      };
  const WearableIcon = wearableBadge.Icon;

  const voiceStateMeta: Record<
    VoiceAssistantState,
    { label: string; classes: string; pulse?: boolean }
  > = {
    disabled: {
      label: 'Voice Disabled',
      classes: 'bg-secondary text-muted-foreground border-border',
    },
    starting: {
      label: 'Starting Mic…',
      classes: 'bg-secondary text-primary border-primary/40',
    },
    wake_listening: {
      label: 'Listening for "Hey SENTRA"',
      classes: 'bg-accent/15 text-accent border-accent/50',
      pulse: true,
    },
    command_listening: {
      label: 'Listening — Speak Now',
      classes: 'bg-primary/20 text-primary border-primary',
      pulse: true,
    },
    processing: {
      label: 'Processing…',
      classes: 'bg-primary/15 text-primary border-primary/50',
    },
    speaking: {
      label: 'Speaking',
      classes: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/50',
    },
    permission_blocked: {
      label: 'Mic Permission Blocked',
      classes: 'bg-destructive/15 text-destructive border-destructive/50',
    },
    unsupported: {
      label: 'Voice Unsupported',
      classes: 'bg-secondary text-muted-foreground border-border',
    },
    error: {
      label: 'Microphone Error',
      classes: 'bg-destructive/15 text-destructive border-destructive/50',
    },
  };
  const currentVoiceMeta = voiceStateMeta[voice.assistantState];

  const assistantNavItems: Array<{
    id: SentraSection;
    label: string;
    mobileLabel: string;
    Icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'assistant', label: 'Assistant', mobileLabel: 'Assistant', Icon: Mic },
    { id: 'memory', label: `Contextual Memory (${memories.length})`, mobileLabel: 'Memory', Icon: Bookmark },
  ];

  const companionNavItems: Array<{
    id: SentraSection;
    label: string;
    mobileLabel: string;
    Icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'device', label: 'Device & Analytics', mobileLabel: 'Device', Icon: Cpu },
    { id: 'settings', label: 'Settings & Diagnostics', mobileLabel: 'Settings', Icon: Sliders },
  ];

  const handleCameraSourceChange = (nextSource: CameraSourceType) => {
    updateSettings({ ...settings, cameraSource: nextSource });
    setDetectedObjects([]);
    setDetectionTimestamp(null);
  };

  const showCameraOnMobile =
    activeSection === 'assistant';

  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col gap-3 sm:gap-4 px-3.5 sm:px-5 safe-top pb-24 md:pb-6 text-foreground selection:bg-primary/20">
      {/* Top Header */}
      <header className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border pb-3">
        <div>
          <h1 className="text-xl sm:text-3xl font-extrabold tracking-widest text-primary">
            SENTRA
          </h1>
          <p className="text-[11px] sm:text-xs text-muted-foreground">
            Voice-First Assistive Companion
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 text-xs font-bold font-mono">
          {/* Wearable Connection Status */}
          <span
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1.5 ${wearableBadge.classes}`}
          >
            <WearableIcon className="h-3.5 w-3.5" />
            <span className="hidden xs:inline">{wearableBadge.label}</span>
            <span className="xs:hidden">{wearableBadge.label === 'No Hardware' ? 'No HW' : wearableBadge.label}</span>
          </span>

          {/* Power Bank / Battery Life Percentage Indicator */}
          {(() => {
            const BattIcon = batteryStatus.charging
              ? BatteryCharging
              : batteryStatus.alertLevel === 'critical'
              ? BatteryWarning
              : batteryStatus.alertLevel === 'low'
              ? BatteryLow
              : Battery;
            const battClasses =
              batteryStatus.alertLevel === 'critical'
                ? 'bg-destructive/15 text-destructive border-destructive/60 animate-pulse'
                : batteryStatus.alertLevel === 'low'
                ? 'bg-amber-500/15 text-amber-300 border-amber-500/60'
                : batteryStatus.alertLevel === 'charging'
                ? 'bg-success/15 text-success border-success/40'
                : 'bg-secondary text-foreground border-border hover:border-primary';
            const pct = batteryStatus.percent;
            const segments = [15, 40, 65, 85];
            return (
              <button
                type="button"
                onClick={() => setActiveSection('device')}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1.5 transition-colors ${battClasses}`}
                title={batteryStatus.detail}
                aria-label={batteryStatus.detail}
              >
                <BattIcon className="h-3.5 w-3.5 shrink-0" />
                {pct !== null && (
                  <span className="inline-flex items-end gap-0.5 h-2.5" aria-hidden="true">
                    {segments.map((thresh) => {
                      const lit = pct >= thresh;
                      const barColor = !lit
                        ? 'bg-muted-foreground/25'
                        : batteryStatus.alertLevel === 'critical'
                        ? 'bg-destructive'
                        : batteryStatus.alertLevel === 'low'
                        ? 'bg-amber-400'
                        : batteryStatus.alertLevel === 'charging'
                        ? 'bg-success'
                        : 'bg-primary';
                      return (
                        <span
                          key={thresh}
                          className={`w-1 h-2.5 rounded-[1px] ${barColor}`}
                        />
                      );
                    })}
                  </span>
                )}
                <span className="tabular-nums">{batteryStatus.label}</span>
              </button>
            );
          })()}

          {/* Clear AI Visual Analysis Status Badge */}
          <span
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1.5 ${
              !isOnline
                ? 'bg-amber-500/15 text-amber-300 border-amber-500/50'
                : 'bg-secondary text-foreground border-border'
            }`}
          >
            {!isOnline ? (
              <WifiOff className="h-3.5 w-3.5 text-amber-400" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 text-primary" />
            )}
            <span>
              {!isOnline
                ? 'Offline'
                : lastAppError
                ? 'AI unavailable'
                : 'AI Visual Analysis'}
            </span>
          </span>

          {/* Quick Mute / Unmute Button */}
          <button
            type="button"
            onClick={() => updateSettings({ ...settings, voiceMuted: !settings.voiceMuted })}
            className={`inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg border px-2 py-1.5 transition-colors ${
              settings.voiceMuted
                ? 'bg-destructive/15 text-destructive border-destructive/40'
                : 'bg-secondary text-foreground border-border hover:border-primary'
            }`}
            aria-label={settings.voiceMuted ? 'Unmute SENTRA audio' : 'Mute SENTRA audio'}
            title={settings.voiceMuted ? 'Unmute SENTRA audio' : 'Mute SENTRA audio'}
          >
            {settings.voiceMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4 text-primary" />}
          </button>

          {/* Firebase Google Sign-In / Signed-In Account Badge */}
          {firebase.user ? (
            <button
              type="button"
              onClick={firebase.signOut}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-success/40 bg-success/10 px-2.5 py-1.5 text-success hover:bg-success/20 transition-colors"
              title={`Signed in as ${firebase.user.email || firebase.user.displayName}. Click to sign out.`}
            >
              <UserIcon className="h-3.5 w-3.5 shrink-0" />
              <span className="max-w-[110px] truncate">
                {firebase.user.displayName?.split(' ')[0] || firebase.user.email?.split('@')[0] || 'Account'}
              </span>
              <LogOut className="h-3 w-3 opacity-80" />
            </button>
          ) : (
            <button
              type="button"
              onClick={firebase.signIn}
              disabled={!firebase.authReady}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-primary/50 bg-primary/15 px-2.5 py-1.5 text-primary hover:bg-primary/25 transition-colors disabled:opacity-50"
            >
              <LogIn className="h-3.5 w-3.5" />
              <span>Sign In</span>
            </button>
          )}

          <PWAInstallButton compact />
        </div>
      </header>

      <OfflineIndicator />

      {batteryWarning && (
        <div
          role="alert"
          className={`rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs sm:text-sm font-bold ${
            batteryWarning.severity === 'critical'
              ? 'bg-destructive/15 border-destructive/60 text-destructive'
              : 'bg-amber-500/15 border-amber-500/60 text-amber-300'
          }`}
        >
          <div className="flex items-center gap-2">
            <BatteryWarning className="h-4 w-4 shrink-0" />
            <span>{batteryWarning.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setBatteryWarning(null)}
            aria-label="Dismiss battery warning"
            className="rounded-lg p-1 opacity-80 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Desktop Navigation Clearly Separating AI Assistant vs Wearable Companion */}
      <nav
        aria-label="Primary Sections"
        className="hidden md:flex flex-wrap items-center justify-between gap-2 text-xs font-bold"
      >
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
          <span className="text-[10px] uppercase tracking-wider text-muted-foreground pr-1 shrink-0">
            Assistant
          </span>
          {assistantNavItems.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveSection(id)}
              className={`flex items-center gap-1.5 px-3 py-2.5 rounded-lg shrink-0 transition-colors border ${
                activeSection === id
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-secondary text-muted-foreground border-border/60 hover:text-foreground hover:bg-card'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5 py-0.5">
          <span className="text-[10px] uppercase tracking-wider text-muted-foreground pr-1 shrink-0">
            Wearable
          </span>
          {companionNavItems.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveSection(id)}
              className={`flex items-center gap-1.5 px-3 py-2.5 rounded-lg shrink-0 transition-colors border ${
                activeSection === id
                  ? 'bg-accent text-accent-foreground border-accent'
                  : 'bg-secondary text-muted-foreground border-border/60 hover:text-foreground hover:bg-card'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </nav>

      {/* Main Two-Column Responsive Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start flex-1">
        {/* Left Column: Persistent CameraView (stays mounted on mobile across tab switches so stream never drops) */}
        <div className={`lg:col-span-5 space-y-3 ${showCameraOnMobile ? 'block' : 'hidden lg:block'}`}>
          <CameraView
            ref={cameraRef}
            cameraSource={settings.cameraSource}
            onChangeCameraSource={handleCameraSourceChange}
            findingGoal={currentGoal?.targetObject || null}
            onStopFinding={() => setCurrentGoal(null)}
            facingMode={settings.cameraFacing}
            onToggleFacingMode={() => {
              const next = settings.cameraFacing === 'environment' ? 'user' : 'environment';
              updateSettings({ ...settings, cameraFacing: next, selectedCameraDeviceId: null });
            }}
            selectedDeviceId={settings.selectedCameraDeviceId}
            onSelectDeviceId={(id) => updateSettings({ ...settings, selectedCameraDeviceId: id })}
            wearableDeviceId={settings.selectedWearableDeviceId}
            detectedObjects={detectedObjects}
            detectionTimestamp={detectionTimestamp}
            detectionStale={detectionStale}
            hazard={activeHazard?.source === 'sensor_hardware' ? null : activeHazard}
            activePerceptionPrompt={activePerceptionPrompt}
            onCameraActiveChange={setIsCameraReady}
          />

          {/* Compact Telemetry Summary Strip below Camera */}
          {(() => {
            const liveFusion = evaluateSensorFusion(activeDevice);
            return (
          <div className="rounded-xl bg-card border border-border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
            <span className="text-muted-foreground">
              Forward ToF:{' '}
              <strong className="text-foreground tabular-nums">
                {liveFusion.forwardStatus === 'valid' && liveFusion.forwardDistanceCm != null
                  ? `${Math.round(liveFusion.forwardDistanceCm)} cm`
                  : '—'}
              </strong>
            </span>
            <span className="text-muted-foreground">
              Downward:{' '}
              <strong className="text-foreground tabular-nums">
                {liveFusion.downwardDropOffCapable && activeDevice?.sensors.downwardDistanceMm != null
                  ? `${activeDevice.sensors.downwardDistanceMm} mm`
                  : '—'}
              </strong>
            </span>
            <span className="text-muted-foreground">
              Stream:{' '}
              <strong className={sseConnected ? 'text-success' : 'text-muted-foreground'}>
                {sseConnected ? 'SSE Live' : 'Polling'}
              </strong>
            </span>
          </div>
            );
          })()}
        </div>

        {/* Right Column: Active Section Content */}
        <div className="lg:col-span-7 space-y-3">
          {activeSection === 'assistant' && (
            <div className="space-y-3">
              {/* Clear Voice Assistant State & Hands-Free Status Bar */}
              <div className="rounded-xl bg-card border border-border p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-bold ${currentVoiceMeta.classes}`}
                    >
                      <span
                        className={`h-2 w-2 rounded-full ${
                          currentVoiceMeta.pulse
                            ? 'bg-current animate-ping'
                            : voice.assistantState === 'error' ||
                              voice.assistantState === 'permission_blocked'
                            ? 'bg-destructive'
                            : 'bg-current opacity-60'
                        }`}
                      />
                      <span>{currentVoiceMeta.label}</span>
                    </span>

                    {voice.wakeActivatedNotice && (
                      <span className="text-xs font-bold text-primary animate-pulse">
                        "Hey SENTRA" detected
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {isAudioSpeaking && (
                      <button
                        type="button"
                        onClick={stopSpeaking}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-destructive px-3 py-1.5 text-xs font-bold text-destructive-foreground"
                      >
                        <VolumeX className="h-3.5 w-3.5" />
                        <span>Stop Speaking</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleToggleWakeWord(!settings.wakeWordEnabled)}
                      disabled={!voice.compatibility.speechRecognitionSupported}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-bold transition-colors disabled:opacity-40 ${
                        settings.wakeWordEnabled
                          ? 'bg-primary text-primary-foreground border-primary'
                          : 'bg-secondary text-foreground border-border hover:border-primary'
                      }`}
                    >
                      {settings.wakeWordEnabled ? (
                        <Mic className="h-3.5 w-3.5" />
                      ) : (
                        <MicOff className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {settings.wakeWordEnabled ? 'Hey SENTRA: ON' : 'Enable "Hey SENTRA"'}
                      </span>
                    </button>
                  </div>
                </div>

                {voice.liveTranscript && (
                  <p className="text-xs font-mono text-primary bg-primary/10 border border-primary/30 rounded-lg px-2.5 py-1.5">
                    Hearing: "{voice.liveTranscript}"
                  </p>
                )}

                {voice.voiceError && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive/15 border border-destructive/40 px-3 py-2 text-xs text-destructive">
                    <div className="flex items-center gap-2 min-w-0">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span className="break-words">{voice.voiceError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={voice.restartMicrophone}
                      className="inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-destructive px-2.5 py-1 text-xs font-bold text-destructive-foreground shrink-0"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>Restart Mic</span>
                    </button>
                  </div>
                )}

                <p className="text-[11px] text-muted-foreground">
                  {settings.wakeWordEnabled
                    ? 'Say "Hey SENTRA" while this tab is open to start a real-time conversation.'
                    : 'Camera preview stays on your device. Gemini AI analyzes a snapshot only when you ask a visual question.'}
                </p>
              </div>

              {/* Real-Time Two-Way Gemini 3.8 Live Conversation Bar */}
              <div className="rounded-xl bg-card border border-primary/40 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wider text-primary">
                      <PhoneCall className="h-4 w-4" />
                      <span>Real-Time Voice Conversation ({liveVoice.modelUsed})</span>
                      {liveVoice.status === 'connected' && (
                        <span className="inline-flex items-center gap-1 rounded bg-success/15 border border-success/40 px-1.5 py-0.5 text-[10px] font-mono text-success">
                          {liveVoice.isModelSpeaking ? 'SPEAKING' : 'LIVE MIC'}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Full-duplex 16kHz/24kHz audio + live {settings.cameraSource === 'esp32_camera' ? 'OV2640 & VL53L0X hardware stream' : 'camera & sensor context'}.
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Live voice persona"
                      value={liveVoicePersona}
                      onChange={(e) => setLiveVoicePersona(e.target.value as LiveVoiceName)}
                      disabled={liveVoice.status === 'connected' || liveVoice.status === 'connecting'}
                      className="rounded-lg bg-secondary border border-border px-2 py-1.5 text-xs font-mono text-foreground disabled:opacity-50"
                    >
                      {(['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir'] as const).map((v) => (
                        <option key={v} value={v}>
                          Voice: {v}
                        </option>
                      ))}
                    </select>

                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleToggleLiveVoice}
                  className={`flex min-h-[80px] w-full items-center justify-center gap-3 rounded-2xl px-4 py-4 text-xl font-extrabold shadow-lg transition-colors ${
                    liveVoice.status === 'connected' || liveVoice.status === 'connecting'
                      ? 'bg-destructive text-destructive-foreground'
                      : 'bg-primary text-primary-foreground hover:brightness-110'
                  }`}
                >
                  {liveVoice.status === 'connected' || liveVoice.status === 'connecting' ? (
                    <><PhoneOff className="h-7 w-7" /><span>{liveVoice.status === 'connecting' ? 'Cancel connection' : 'End conversation'}</span></>
                  ) : (
                    <><PhoneCall className="h-7 w-7" /><span>Start real-time conversation</span></>
                  )}
                </button>

                {liveVoice.error && (
                  <p className="rounded-lg bg-destructive/15 border border-destructive/40 px-2.5 py-1.5 text-xs font-mono text-destructive">
                    {liveVoice.error}
                  </p>
                )}

                {liveVoice.status === 'connected' && (
                  <div className="rounded-lg bg-secondary/70 border border-border p-2.5 space-y-1 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-muted-foreground">
                      <span>
                        Hardware Link:{' '}
                        <strong className={liveVoice.hardwareLinked ? 'text-success' : 'text-foreground'}>
                          {liveVoice.hardwareLinked ? `${settings.selectedWearableDeviceId} Connected` : 'Standby'}
                        </strong>
                      </span>
                      <span>
                        Firestore Log: {firebase.user ? 'Auto-syncing turns' : 'Sign in to save history'}
                      </span>
                    </div>
                    {liveVoice.userTranscript && (
                      <p className="text-foreground">
                        <span className="font-bold text-primary">You:</span> {liveVoice.userTranscript}
                      </p>
                    )}
                    {liveVoice.assistantTranscript && (
                      <p className="text-foreground">
                        <span className="font-bold text-accent">SENTRA:</span> {liveVoice.assistantTranscript}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Spoken Response & Transcript Card */}
              <section
                aria-live="polite"
                className="relative flex min-h-[6.5rem] flex-col justify-center rounded-xl bg-card border border-border p-4"
              >
                {spokenTranscript && (
                  <p className="mb-1 text-sm font-semibold text-muted-foreground pr-20">
                    You: <span className="text-foreground">"{spokenTranscript}"</span>
                  </p>
                )}

                <p className="text-base sm:text-xl font-bold leading-relaxed text-foreground select-text pr-20">
                  {isProcessing ? (
                    <span className="flex items-center gap-2 text-primary">
                      <Eye className="h-5 w-5" />
                      <span>Observing and reasoning…</span>
                    </span>
                  ) : (
                    assistantResponse
                  )}
                </p>

                {!isProcessing && assistantResponse && (
                  <div className="absolute right-3 top-3 flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => speakText(assistantResponse, settings.speechRate)}
                      className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg p-2 text-muted-foreground hover:text-primary hover:bg-secondary transition-colors"
                      aria-label="Replay spoken response"
                      title="Speak again"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={stopSpeaking}
                      className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg p-2 text-muted-foreground hover:text-destructive hover:bg-secondary transition-colors"
                      aria-label="Silence speech output"
                      title="Stop speaking"
                    >
                      <VolumeX className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </section>

              {/* Reach Guidance Card (when target is in arm's reach) */}
              {reachGuidance && reachGuidance.active && (
                <div className="rounded-xl bg-emerald-950/40 border border-emerald-500/70 p-3.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-400 border border-emerald-500/50">
                      <Crosshair className="h-5 w-5" />
                    </div>
                    <div>
                      <div className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                        Reach Guidance · {reachGuidance.clockPosition}
                      </div>
                      <p className="text-base font-bold text-emerald-100">
                        {reachGuidance.handInstruction}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => speakText(reachGuidance.handInstruction, settings.speechRate)}
                    className="min-h-[40px] rounded-lg bg-emerald-500/20 px-3 py-2 text-xs font-bold text-emerald-300 hover:bg-emerald-500/30 border border-emerald-500/40 shrink-0"
                  >
                    Repeat
                  </button>
                </div>
              )}

              {/* Quick Voice Mode Actions (routed through Gemini 3.8 Live) */}
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() =>
                    void sendViaGeminiLive(
                      'Describe what is in front of me right now, including any obstacles and clock positions.'
                    )
                  }
                  disabled={isProcessing}
                  className="flex min-h-[52px] items-center justify-center gap-2 rounded-xl bg-secondary p-3.5 text-sm sm:text-base font-bold border border-border hover:bg-card transition-colors disabled:opacity-60"
                >
                  <Eye className="h-5 w-5 text-primary shrink-0" />
                  <span>Describe Scene</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowQuickFindInput((v) => !v)}
                  disabled={isProcessing}
                  className="flex min-h-[52px] items-center justify-center gap-2 rounded-xl bg-secondary p-3.5 text-sm sm:text-base font-bold border border-border hover:bg-card transition-colors disabled:opacity-60"
                >
                  <Crosshair className="h-5 w-5 text-accent shrink-0" />
                  <span>Find Object</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void sendViaGeminiLive('Read any visible text in front of me right now.')
                  }
                  disabled={isProcessing}
                  className="flex min-h-[52px] items-center justify-center gap-2 rounded-xl bg-secondary p-3.5 text-sm sm:text-base font-bold border border-border hover:bg-card transition-colors disabled:opacity-60"
                >
                  <Layers className="h-5 w-5 text-emerald-400 shrink-0" />
                  <span>Read Text</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void sendViaGeminiLive(
                      'Remember the main objects and landmarks visible here right now using save_contextual_memory.'
                    )
                  }
                  disabled={isProcessing}
                  className="flex items-center justify-center gap-2 rounded-xl bg-secondary p-3.5 text-base font-bold border border-border hover:bg-card transition-colors disabled:opacity-60"
                >
                  <Bookmark className="h-5 w-5 text-primary" />
                  <span>Remember Spot</span>
                </button>
              </div>

              {/* Inline Quick Find Input (replaces window.prompt) */}
              {showQuickFindInput && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (quickFindValue.trim()) {
                      void sendViaGeminiLive(
                        `Help me find ${quickFindValue.trim()} in the live camera view and guide me to it.`
                      );
                      setQuickFindValue('');
                      setShowQuickFindInput(false);
                    }
                  }}
                  className="flex gap-2 rounded-xl bg-card border border-primary/50 p-2.5"
                >
                  <input
                    type="text"
                    value={quickFindValue}
                    onChange={(e) => setQuickFindValue(e.target.value)}
                    placeholder="Object to find (e.g., water bottle, keys)..."
                    className="flex-1 rounded-lg bg-secondary px-3 py-2 text-sm text-foreground border border-border focus:border-primary focus:outline-none"
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="rounded-lg bg-primary px-4 py-2 text-xs font-bold text-primary-foreground"
                  >
                    Locate
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowQuickFindInput(false)}
                    aria-label="Close find input"
                    className="rounded-lg bg-secondary p-2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </form>
              )}

              {/* Active Hazard Banner */}
              {activeHazard && activeHazard.source !== 'sensor_hardware' && (
                <div className="rounded-xl bg-destructive/15 border border-destructive/60 p-3 flex items-center justify-between gap-2 text-sm font-bold text-destructive">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-5 w-5 shrink-0" />
                    <span>
                      Hazard ({activeHazard.source === 'sensor_simulator' ? 'Simulator' : 'Vision'}): {activeHazard.description}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveHazard(null)}
                    className="text-xs underline shrink-0"
                  >
                    Dismiss
                  </button>
                </div>
              )}

              {/* Keyboard / Typed Fallback Input */}
              <div className="pt-1">
                {!showTextInput ? (
                  <button
                    type="button"
                    onClick={() => setShowTextInput(true)}
                    className="w-full py-1.5 text-center text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors"
                  >
                    Prefer typing? Open text query bar
                  </button>
                ) : (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (typedQuery.trim()) {
                        handleUserQuery(typedQuery.trim());
                        setTypedQuery('');
                      }
                    }}
                    className="flex gap-2"
                  >
                    <input
                      type="text"
                      value={typedQuery}
                      onChange={(e) => setTypedQuery(e.target.value)}
                      placeholder="Ask SENTRA (e.g., 'Describe surroundings' or 'Where are my keys?')..."
                      className="flex-1 rounded-lg bg-card px-4 py-2.5 text-sm border border-border focus:border-primary focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={isProcessing || !typedQuery.trim()}
                      className="rounded-lg bg-primary px-4 text-primary-foreground hover:brightness-110 disabled:opacity-50"
                      aria-label="Send query"
                    >
                      <Send className="h-4 w-4" />
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}

          {activeSection === 'memory' && (
            <ContextualMemoryView
              memories={memories}
              onAddMemory={handleAddMemory}
              onDeleteMemory={handleDeleteMemory}
              onClearAll={handleClearMemories}
              onSpeakMemory={(item) =>
                speakText(`${item.label}: ${item.note}`, settings.speechRate)
              }
              onFindMemoryTarget={(label) => {
                handleUserQuery(`Find ${label}`);
                setActiveSection('assistant');
              }}
            />
          )}

          {activeSection === 'device' && (
            <DeviceStatusView
              devices={devices}
              activeDevice={activeDevice}
              selectedDeviceId={settings.selectedWearableDeviceId}
              onSelectDeviceId={(id) => updateSettings({ ...settings, selectedWearableDeviceId: id })}
              sseConnected={sseConnected}
              telemetryError={telemetryError}
              analytics={analytics}
              analyticsRange={analyticsRange}
              onChangeAnalyticsRange={setAnalyticsRange}
              includeSimulatedAnalytics={includeSimulatedAnalytics}
              onToggleIncludeSimulated={setIncludeSimulatedAnalytics}
              onRefreshAnalytics={() => refreshAnalytics(null)}
              audioOwnership={audioOwnership}
              onChangeAudioOwnership={handleAudioOwnershipChange}
            />
          )}

          {activeSection === 'settings' && (
            <SettingsDiagnosticsView
              settings={settings}
              onUpdateSettings={updateSettings}
              activeDevice={activeDevice}
              cameraDiagnostics={cameraRef.current?.getCameraDiagnostics() || null}
              lastAppError={lastAppError}
              voiceState={voice.assistantState}
              voiceError={voice.voiceError}
              voiceCompatibility={voice.compatibility}
              micTestActive={voice.micTestActive}
              micTestTranscript={voice.micTestTranscript}
              micTestError={voice.micTestError}
              onStartMicTest={voice.startMicTest}
              onStopMicTest={voice.stopMicTest}
              onToggleWakeWord={handleToggleWakeWord}
              onRestartMicrophone={voice.restartMicrophone}
              navigationSnapshot={navSnapshot}
              failSafeStatus={failSafeStatus}
              frameStreamStats={frameStreamStats}
              onDeviceRegistered={(deviceId) => {
                updateSettings({ ...settings, selectedWearableDeviceId: deviceId });
                refreshAnalytics(null);
              }}
            />
          )}
        </div>
      </div>

      {/* Footer Session Counters */}
      <footer className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-muted-foreground border-t border-border pt-3">
        <div>
          Queries: {stats.calls} · Avg:{' '}
          {stats.calls ? Math.round(stats.totalMs / stats.calls) : 0}ms · Alerts: {stats.hazards}
        </div>
        <div>SENTRA Phase-2 Prototype · Voice-First Accessibility Assistant</div>
      </footer>

      {/* Mobile More Drawer (Spatial Awareness, Contextual Memory, Settings & Diagnostics) */}
      {showMobileMoreMenu && (
        <div
          className="md:hidden fixed inset-0 z-40 bg-black/60 flex items-end"
          onClick={() => setShowMobileMoreMenu(false)}
        >
          <div
            className="w-full rounded-t-2xl bg-card border-t border-border p-4 pb-24 space-y-2 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-1 border-b border-border/60">
              <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                More SENTRA Sections
              </span>
              <button
                type="button"
                onClick={() => setShowMobileMoreMenu(false)}
                className="rounded-lg p-1.5 text-muted-foreground hover:text-foreground"
                aria-label="Close navigation menu"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {(
              [
                { id: 'memory', label: `Contextual Memory (${memories.length})`, Icon: Bookmark, group: 'AI Assistant' },
                { id: 'settings', label: 'Settings & Diagnostics', Icon: Sliders, group: 'Wearable & App' },
              ] as const
            ).map(({ id, label, Icon, group }) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setActiveSection(id);
                  setShowMobileMoreMenu(false);
                }}
                className={`w-full min-h-[48px] flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm font-bold border ${
                  activeSection === id
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-secondary text-foreground border-border'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <Icon className="h-4 w-4" />
                  <span>{label}</span>
                </span>
                <span className="text-[11px] font-mono opacity-75">{group}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Mobile-First Fixed Bottom Navigation Dock (large 44px+ touch targets) */}
      <nav
        aria-label="Mobile Navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 safe-bottom-nav bg-card/95 backdrop-blur-md border-t border-border px-2 pt-1.5"
      >
        <div className="grid grid-cols-3 gap-1 max-w-lg mx-auto">
          {(
            [
              { id: 'assistant', label: 'Assistant', Icon: Mic },
              { id: 'device', label: 'Wearable', Icon: Cpu },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = activeSection === id && !showMobileMoreMenu;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setActiveSection(id);
                  setShowMobileMoreMenu(false);
                }}
                className={`flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1 text-[11px] font-bold transition-colors ${
                  active ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="h-4 w-4" />
                <span>{label}</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => setShowMobileMoreMenu((v) => !v)}
            className={`flex min-h-[52px] flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1 text-[11px] font-bold transition-colors ${
              showMobileMoreMenu ||
              activeSection === 'memory' ||
              activeSection === 'settings'
                ? 'bg-accent text-accent-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            <Menu className="h-4 w-4" />
            <span>More</span>
          </button>
        </div>
      </nav>
    </main>
  );
}
