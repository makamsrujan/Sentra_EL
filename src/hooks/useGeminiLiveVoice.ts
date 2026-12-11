import { useCallback, useEffect, useRef, useState } from 'react';
import type { CameraSourceType } from '../types/deviceProtocol';
import type { SentraMemoryItem } from '../types/sentra';
import type { LiveVoiceName } from '../lib/firebase';
import {
  LatestFrameProcessor,
  computeAdaptiveStreamParams,
  type CameraStreamStats,
} from '../utils/cameraStreamOptimizer';

export type LiveVoiceStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error';

export interface LiveVoiceHookOptions {
  deviceId: string;
  cameraSource: CameraSourceType;
  voiceName?: LiveVoiceName;
  muted?: boolean;
  volume?: number;
  memories?: SentraMemoryItem[];
  captureBrowserSnapshot?: () => Promise<{ dataUrl: string | null; timestamp: number | null }>;
  onMemorySaved?: (item: SentraMemoryItem) => void;
  onHardwareEvent?: (evt: { event: string; distanceCm?: number | null; deviceId?: string; activeDestination?: string | null }) => void;
  onNavigationEvent?: (evt: {
    event: 'STARTED' | 'NAVIGATING' | 'HAZARD_STOP' | 'REASSESSING' | 'PAUSED' | 'ARRIVED' | 'CANCELLED';
    state?: string;
    destination?: string | null;
    reason?: string;
    interruptionCount?: number;
  }) => void;
  onFrameCaptured?: (timestampMs: number) => void;
  onFrameStatsChange?: (stats: CameraStreamStats) => void;
  onTurnComplete?: (turn: { userTranscript: string; assistantTranscript: string }) => void;
}

function float32ToPcm16Base64(float32: Float32Array): string {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const byteLength = binary.length;
  const buffer = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const sampleCount = Math.floor(byteLength / 2);
  const view = new DataView(buffer);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function useGeminiLiveVoice(options: LiveVoiceHookOptions) {
  const [status, setStatus] = useState<LiveVoiceStatus>('disconnected');
  const [error, setError] = useState<string | null>(null);
  const [modelUsed, setModelUsed] = useState<string>('gemini-3.8-live');
  const [hardwareLinked, setHardwareLinked] = useState(false);
  const [isModelSpeaking, setIsModelSpeaking] = useState(false);
  const [userTranscript, setUserTranscript] = useState('');
  const [assistantTranscript, setAssistantTranscript] = useState('');

  const wsRef = useRef<WebSocket | null>(null);
  const connectionIdRef = useRef(0);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const videoTimerRef = useRef<number | null>(null);
  const frameProcessorRef = useRef<LatestFrameProcessor>(new LatestFrameProcessor(4000));
  const frameSeqRef = useRef(0);
  const consecutiveFailuresRef = useRef(0);
  const navigationActiveRef = useRef(false);

  const mutedRef = useRef(Boolean(options.muted));
  mutedRef.current = Boolean(options.muted);
  const volumeRef = useRef(typeof options.volume === 'number' ? options.volume : 0.9);
  volumeRef.current = typeof options.volume === 'number' ? options.volume : 0.9;
  const captureSnapshotRef = useRef(options.captureBrowserSnapshot);
  captureSnapshotRef.current = options.captureBrowserSnapshot;
  const cameraSourceRef = useRef(options.cameraSource);
  cameraSourceRef.current = options.cameraSource;
  const deviceIdRef = useRef(options.deviceId);
  deviceIdRef.current = options.deviceId;
  const onMemorySavedRef = useRef(options.onMemorySaved);
  const memoriesRef = useRef(options.memories);
  memoriesRef.current = options.memories;
  onMemorySavedRef.current = options.onMemorySaved;
  const onHardwareEventRef = useRef(options.onHardwareEvent);
  onHardwareEventRef.current = options.onHardwareEvent;
  const onNavigationEventRef = useRef(options.onNavigationEvent);
  onNavigationEventRef.current = options.onNavigationEvent;
  const onFrameCapturedRef = useRef(options.onFrameCaptured);
  onFrameCapturedRef.current = options.onFrameCaptured;
  const onFrameStatsChangeRef = useRef(options.onFrameStatsChange);
  onFrameStatsChangeRef.current = options.onFrameStatsChange;
  const onTurnCompleteRef = useRef(options.onTurnComplete);
  onTurnCompleteRef.current = options.onTurnComplete;

  useEffect(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN && status === 'connected') {
      wsRef.current.send(JSON.stringify({ type: 'memory_context', memories: options.memories || [] }));
    }
  }, [options.memories, status]);

  const userTurnBufferRef = useRef('');
  const assistantTurnBufferRef = useRef('');

  useEffect(() => {
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = mutedRef.current ? 0 : volumeRef.current;
    }
  }, [options.muted, options.volume]);

  const stopPlaybackQueue = useCallback(() => {
    for (const source of activeSourcesRef.current) {
      try {
        source.stop();
        source.disconnect();
      } catch {}
    }
    activeSourcesRef.current.clear();
    if (outputCtxRef.current) {
      nextStartTimeRef.current = outputCtxRef.current.currentTime;
    } else {
      nextStartTimeRef.current = 0;
    }
    setIsModelSpeaking(false);
  }, []);

  const schedulePcm24kChunk = useCallback((base64Data: string) => {
    const outCtx = outputCtxRef.current;
    const gain = gainNodeRef.current;
    if (!outCtx || !gain) return;
    if (outCtx.state === 'suspended') {
      outCtx.resume().catch(() => {});
    }

    const samples = base64Pcm16ToFloat32(base64Data);
    if (samples.length === 0) return;

    const buffer = outCtx.createBuffer(1, samples.length, 24000);
    buffer.getChannelData(0).set(samples);

    const source = outCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);

    const now = outCtx.currentTime;
    const startAt = Math.max(now + 0.01, nextStartTimeRef.current);
    nextStartTimeRef.current = startAt + buffer.duration;

    activeSourcesRef.current.add(source);
    setIsModelSpeaking(true);
    source.onended = () => {
      activeSourcesRef.current.delete(source);
      if (activeSourcesRef.current.size === 0) {
        setIsModelSpeaking(false);
      }
    };
    source.start(startAt);
  }, []);

  const disconnect = useCallback(() => {
    connectionIdRef.current += 1;
    if (videoTimerRef.current !== null) {
      window.clearTimeout(videoTimerRef.current);
      videoTimerRef.current = null;
    }
    frameProcessorRef.current.reset();
    frameSeqRef.current = 0;
    consecutiveFailuresRef.current = 0;
    navigationActiveRef.current = false;
    stopPlaybackQueue();

    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {}
      processorRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      micStreamRef.current = null;
    }
    if (inputCtxRef.current) {
      inputCtxRef.current.close().catch(() => {});
      inputCtxRef.current = null;
    }
    if (outputCtxRef.current) {
      outputCtxRef.current.close().catch(() => {});
      outputCtxRef.current = null;
      gainNodeRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {}
      wsRef.current = null;
    }
    setStatus('disconnected');
    setHardwareLinked(false);
    setIsModelSpeaking(false);
  }, [stopPlaybackQueue]);

  useEffect(() => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({
          type: 'set_source',
          deviceId: options.deviceId,
          source: options.cameraSource,
        })
      );
    }
  }, [options.deviceId, options.cameraSource]);

  const connect = useCallback(async () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return;
    disconnect();
    const connectionId = connectionIdRef.current;
    setStatus('connecting');
    setError(null);
    userTurnBufferRef.current = '';
    assistantTurnBufferRef.current = '';
    setUserTranscript('');
    setAssistantTranscript('');

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setStatus('error');
      setError('Microphone capture is unavailable in this browser environment.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      if (connectionId !== connectionIdRef.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      micStreamRef.current = stream;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      const outputCtx = new AudioContext({ sampleRate: 24000 });
      const gain = outputCtx.createGain();
      gain.gain.value = mutedRef.current ? 0 : volumeRef.current;
      gain.connect(outputCtx.destination);

      inputCtxRef.current = inputCtx;
      outputCtxRef.current = outputCtx;
      gainNodeRef.current = gain;
      nextStartTimeRef.current = outputCtx.currentTime;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const qs = new URLSearchParams({
        deviceId: deviceIdRef.current || 'ESP32-S3-SENTRA-001',
        source: cameraSourceRef.current,
        voice: options.voiceName || 'Zephyr',
      });
      const ws = new WebSocket(`${proto}//${window.location.host}/api/live/voice?${qs.toString()}`);
      wsRef.current = ws;

      ws.onopen = () => {
        const source = inputCtx.createMediaStreamSource(stream);
        const processor = inputCtx.createScriptProcessor(4096, 1, 1);
        processorRef.current = processor;

        processor.onaudioprocess = (ev) => {
          if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
          const pcm = ev.inputBuffer.getChannelData(0);
          const base64 = float32ToPcm16Base64(pcm);
          wsRef.current.send(JSON.stringify({ type: 'audio', data: base64 }));
        };

        source.connect(processor);
        processor.connect(inputCtx.destination);

        const runVideoTick = async () => {
          if (
            wsRef.current !== ws ||
            ws.readyState !== WebSocket.OPEN ||
            connectionId !== connectionIdRef.current
          ) {
            return;
          }

          let captureMs = 0;
          if (cameraSourceRef.current === 'browser_camera' && captureSnapshotRef.current) {
            if (ws.bufferedAmount > 128 * 1024) {
              // Backpressure protection: skip sending when socket queue is backed up
              consecutiveFailuresRef.current += 1;
            } else {
              const startMs = Date.now();
              try {
                const snap = await captureSnapshotRef.current();
                const now = Date.now();
                captureMs = now - startMs;
                if (snap.dataUrl && snap.dataUrl.includes(',')) {
                  const b64 = snap.dataUrl.split(',')[1];
                  if (b64) {
                    const mid = Math.floor(b64.length / 2);
                    const contentHash = `${b64.length}:${b64.slice(0, 48)}:${b64.slice(mid, mid + 48)}:${b64.slice(-48)}`;
                    const seq = ++frameSeqRef.current;
                    const captureTs = snap.timestamp ?? now;
                    const decision = frameProcessorRef.current.ingest(
                      {
                        sequence: seq,
                        captureTimestampMs: captureTs,
                        receivedTimestampMs: now,
                        sizeBytes: b64.length,
                        contentHash,
                      },
                      now
                    );
                    if (decision.accepted) {
                      consecutiveFailuresRef.current = 0;
                      ws.send(
                        JSON.stringify({
                          type: 'video',
                          data: b64,
                          sequence: seq,
                          captureTimestampMs: captureTs,
                        })
                      );
                      onFrameCapturedRef.current?.(captureTs);
                    }
                    onFrameStatsChangeRef.current?.(frameProcessorRef.current.getStats(now));
                  } else {
                    consecutiveFailuresRef.current += 1;
                  }
                } else {
                  consecutiveFailuresRef.current += 1;
                }
              } catch {
                consecutiveFailuresRef.current += 1;
              }
            }
          }

          if (
            wsRef.current === ws &&
            ws.readyState === WebSocket.OPEN &&
            connectionId === connectionIdRef.current
          ) {
            const adapted = computeAdaptiveStreamParams({
              avgUploadLatencyMs: captureMs + (ws.bufferedAmount > 32768 ? 500 : 0),
              consecutiveFailures: consecutiveFailuresRef.current,
            });
            const delay = navigationActiveRef.current
              ? Math.max(1200, adapted.frameIntervalMs)
              : Math.max(2500, adapted.frameIntervalMs);
            videoTimerRef.current = window.setTimeout(runVideoTick, delay);
          }
        };

        videoTimerRef.current = window.setTimeout(runVideoTick, 50);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'connected') {
            ws.send(JSON.stringify({ type: 'memory_context', memories: memoriesRef.current || [] }));
            setStatus('connected');
            setModelUsed(msg.model || 'gemini-3.8-live');
            setHardwareLinked(Boolean(msg.hardwareConnected));
            return;
          }
          if (msg.type === 'audio' && typeof msg.data === 'string') {
            schedulePcm24kChunk(msg.data);
            return;
          }
          if (msg.type === 'input_transcript' && typeof msg.text === 'string') {
            userTurnBufferRef.current = `${userTurnBufferRef.current} ${msg.text}`.trim();
            setUserTranscript(userTurnBufferRef.current);
            return;
          }
          if (msg.type === 'output_transcript' && typeof msg.text === 'string') {
            assistantTurnBufferRef.current = `${assistantTurnBufferRef.current} ${msg.text}`.trim();
            setAssistantTranscript(assistantTurnBufferRef.current);
            return;
          }
          if (msg.type === 'interrupted') {
            stopPlaybackQueue();
            return;
          }
          if (msg.type === 'turn_complete') {
            const finalUser = userTurnBufferRef.current.trim();
            const finalAssistant = assistantTurnBufferRef.current.trim();
            if (finalAssistant) {
              onTurnCompleteRef.current?.({
                userTranscript: finalUser,
                assistantTranscript: finalAssistant,
              });
            }
            userTurnBufferRef.current = '';
            assistantTurnBufferRef.current = '';
            return;
          }
          if (msg.type === 'memory_saved' && msg.memory) {
            onMemorySavedRef.current?.(msg.memory);
            return;
          }
          if (msg.type === 'hardware_event') {
            onHardwareEventRef.current?.(msg);
            return;
          }
          if (msg.type === 'navigation_event') {
            const evtName = String(msg.event || '').toUpperCase();
            if (
              evtName === 'STARTED' ||
              evtName === 'NAVIGATING' ||
              evtName === 'REASSESSING' ||
              evtName === 'HAZARD_STOP'
            ) {
              navigationActiveRef.current = true;
            } else if (evtName === 'ARRIVED' || evtName === 'CANCELLED' || evtName === 'PAUSED') {
              navigationActiveRef.current = false;
            }
            onNavigationEventRef.current?.(msg);
            return;
          }
          if (msg.type === 'hardware_state') {
            setHardwareLinked(Boolean(msg.connected));
            return;
          }
          if (msg.type === 'error') {
            setStatus('error');
            setError(msg.message || 'Live voice session error.');
            return;
          }
          if (msg.type === 'closed') {
            disconnect();
            setStatus('error');
            setError(previous => previous || 'The voice service closed the connection. Please try again.');
          }
        } catch {}
      };

      ws.onerror = () => {
        setStatus('error');
        setError('WebSocket connection error during Gemini Live session.');
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          disconnect();
          setStatus('error');
          setError(previous => previous || 'The voice connection ended unexpectedly. Please try again.');
        }
      };
    } catch (err: any) {
      if (connectionId !== connectionIdRef.current) return;
      disconnect();
      setStatus('error');
      setError(err?.message || 'Unable to start microphone or Gemini Live session.');
    }
  }, [disconnect, options.voiceName, schedulePcm24kChunk, stopPlaybackQueue]);

  const sendTextTurn = useCallback(async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return false;

    if (cameraSourceRef.current === 'browser_camera' && captureSnapshotRef.current) {
      try {
        const snap = await captureSnapshotRef.current();
        const now = Date.now();
        if (snap.dataUrl && snap.dataUrl.includes(',') && wsRef.current?.readyState === WebSocket.OPEN) {
          const b64 = snap.dataUrl.split(',')[1];
          if (b64) {
            const seq = ++frameSeqRef.current;
            const captureTs = snap.timestamp ?? now;
            wsRef.current.send(
              JSON.stringify({
                type: 'video',
                data: b64,
                sequence: seq,
                captureTimestampMs: captureTs,
                force: true,
              })
            );
            onFrameCapturedRef.current?.(captureTs);
          }
        }
      } catch {}
    }

    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return false;
    userTurnBufferRef.current = trimmed;
    setUserTranscript(trimmed);
    wsRef.current.send(JSON.stringify({ type: 'text', text: trimmed }));
    return true;
  }, []);

  const sendNavigationControl = useCallback(
    (action: 'pause' | 'resume' | 'cancel', reason?: string) => {
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return false;
      wsRef.current.send(JSON.stringify({ type: 'navigation_control', action, reason }));
      return true;
    },
    []
  );

  const getFrameStreamStats = useCallback(() => {
    return frameProcessorRef.current.getStats();
  }, []);

  useEffect(() => {
    return () => {
      disconnect();
    };
  }, [disconnect]);

  return {
    status,
    error,
    modelUsed,
    hardwareLinked,
    isModelSpeaking,
    userTranscript,
    assistantTranscript,
    connect,
    disconnect,
    sendTextTurn,
    sendNavigationControl,
    getFrameStreamStats,
    stopPlaybackQueue,
  };
}
