import crypto from 'node:crypto';
import type http from 'node:http';
import {
  FunctionDeclaration,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  Type,
} from '@google/genai';
import { WebSocket, WebSocketServer } from 'ws';
import { hasAccess, sameOrigin } from './access';
import { validateJpegBuffer } from './validation';
import { evaluateSensorFusion } from '../src/utils/sensorFusion';
import { PersistentNavigationEngine } from '../src/utils/navigationEngine';
import { evaluatePerceptionConfidence } from '../src/utils/confidencePerception';
import { LatestFrameProcessor } from '../src/utils/cameraStreamOptimizer';
import type { DeviceGateway } from './deviceGateway';
import type { SentraEventStore } from './eventStore';
import { isGeminiApiKeyConfigured } from './geminiService';

export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';
export const ALLOWED_LIVE_VOICES = ['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir'] as const;
export type LiveVoicePersona = (typeof ALLOWED_LIVE_VOICES)[number];

const SENTRA_LIVE_SYSTEM_INSTRUCTION = `You are SENTRA, an intelligent, real-time voice-first assistive companion for blind and visually impaired users, connected to an optional two-board ESP32-S3 sensor controller + paired ESP32-CAM wearable (or the user's phone/browser camera).

IDLE VS. ACTIVE GUIDANCE:
- When NOT actively guiding the user to a destination, answer any spoken or text request (describing scenes, finding objects, reading text, remembering spots, or general questions) with full clarity, helpful detail, and natural intelligence. Do not announce sensor readings unprompted when idle.
- When the user asks you to guide or navigate them to a particular place or object (e.g. "guide me to the door", "take me to the kitchen", "lead me to the chair"), immediately call start_navigation with that destination.
- While actively guiding the user to a destination:
  1. Give concise, calm walking updates on each [CONTINUOUS WALKING GUIDANCE TICK] using clock positions ("at 12 o'clock") and human-scale distances ("two steps ahead", "about 1 meter"), reporting any obstacles and the next safe step.
  2. Continuously watch the live camera feed and sensor alerts for obstacles. If an obstacle blocks the path or an [URGENT OBSTACLE STOP] alert is received, IMMEDIATELY say "Stop!" and state the obstacle, pause directional instructions, reassess with a fresh camera view once clear, and then resume guiding the user to their destination.
  3. Never assume an unobserved or stale path is safe. If the camera view is unclear or stale, tell the user to pause briefly.
  4. When the user reaches the destination or asks to stop, call stop_navigation.

GROUNDING & HARDWARE RULES:
1. Ground visual claims strictly in the live camera frames attached to this session. Describe scenes clearly with clock positions and useful context; when asked to read text, read all visible text accurately and completely.
2. When ESP32-S3 wearable sensors (VL53L0X forward ToF, MPU6050/MPU6500 IMU) are connected and valid in [LIVE SENSOR SNAPSHOT], incorporate those exact distance/motion measurements into your obstacle and navigation responses. When the wearable ESP32-S3 is disconnected or not equipped, rely on the live camera frames attached to this session without refusing visual tasks.
3. Baseline wearable hardware has ONE forward-facing VL53L0X ToF sensor and a 6-axis GY-521 MPU6050/MPU6500 IMU (no compass heading, no downward drop-off sensor). Never claim downward cliff/drop-off safety unless the optional sensor is explicitly reported active.
4. Call get_wearable_telemetry when asked about wearable hardware distance, battery, pitch, or health, unless a fresh [LIVE SENSOR SNAPSHOT] is already attached.
5. Call capture_wearable_snapshot when asked to inspect surroundings via the paired ESP32-CAM and no fresh frame arrived in the last 2 seconds.
6. Call save_contextual_memory when the user asks you to remember where an item or place is located (or clicks Remember Spot). Call find_contextual_memory when asked to recall one; saved locations are past observations, not confirmation of the current scene.`;

const sentraLiveTools: FunctionDeclaration[] = [
  {
    name: 'start_navigation',
    description:
      'Starts continuous live obstacle-aware navigation guidance to a user-requested destination.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        destination: {
          type: Type.STRING,
          description: 'The place, landmark, or object the user wants to be guided to.',
        },
      },
      required: ['destination'],
    },
  },
  {
    name: 'stop_navigation',
    description:
      'Stops or pauses active navigation guidance when the user arrives at the destination, pauses, or cancels.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        status: {
          type: Type.STRING,
          description: 'One of "arrived", "paused", or "cancelled".',
        },
      },
    },
  },
  {
    name: 'find_contextual_memory',
    description: 'Finds previously saved object or place locations.',
    parameters: { type: Type.OBJECT, properties: { query: { type: Type.STRING, description: 'Object or place to find.' } }, required: ['query'] },
  },
  {
    name: 'get_wearable_telemetry',
    description:
      'Returns the live fused hardware telemetry from the ESP32-S3 headband (VL53L0X forward distance, MPU6050 pitch & calibration, battery, OV2640 frame freshness, and hazard status).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        deviceId: {
          type: Type.STRING,
          description: 'Optional ESP32-S3 device identifier.',
        },
      },
    },
  },
  {
    name: 'capture_wearable_snapshot',
    description:
      'Queues a capture_frame command to the connected ESP32-S3 OV2640 camera to grab a fresh JPEG frame immediately.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        deviceId: {
          type: Type.STRING,
          description: 'ESP32-S3 device identifier.',
        },
      },
    },
  },
  {
    name: 'recalibrate_imu',
    description:
      'Queues an IMU calibration command for the GY-521 MPU6050 on the headband.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        deviceId: {
          type: Type.STRING,
          description: 'ESP32-S3 device identifier.',
        },
      },
    },
  },
  {
    name: 'save_contextual_memory',
    description:
      'Saves an object or place location requested by the user into contextual memory.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        label: { type: Type.STRING, description: 'Short name of object or landmark.' },
        note: { type: Type.STRING, description: 'Where the object is positioned.' },
        room: { type: Type.STRING, description: 'Optional room name.' },
      },
      required: ['label', 'note'],
    },
  },
];

export function resolveLiveModelName(): string {
  const raw = process.env.SENTRA_LIVE_MODEL?.trim() || DEFAULT_LIVE_MODEL;
  return raw.replace(/^models\//i, '') || DEFAULT_LIVE_MODEL;
}

export function attachLiveVoiceWebSocket(params: {
  server: http.Server;
  gateway: DeviceGateway;
  store: SentraEventStore;
}): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  const frames = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
  const upgrade = (req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const path = req.url?.split('?')[0];
    if (path === '/api/live/voice') {
      if (!hasAccess(req) || !sameOrigin(req)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
      return;
    }
    if (path !== '/api/device/frame/relay') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const id = req.headers['x-device-id'];
    const token = req.headers['x-device-token'];
    if (typeof id !== 'string' || typeof token !== 'string' || !params.gateway.isPairedCameraTarget(id) ||
        !params.gateway.authenticateHardwareToken(token, id)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    frames.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      ws.on('message', (data, binary) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!binary || !Buffer.isBuffer(data) || !validateJpegBuffer(data).ok) {
          ws.close(1003, 'Expected a JPEG');
          return;
        }
        if (!params.gateway.ingestFrame({ deviceId: id, buffer: data, sourceMode: 'hardware' }).ok) {
          ws.close(1008, 'Frame rejected');
        }
      });
    });
  };
  params.server.on('upgrade', upgrade);
  wss.once('close', () => {
    params.server.off('upgrade', upgrade);
    for (const ws of frames.clients) ws.terminate();
    frames.close();
  });
  params.server.once('close', () => wss.close());


  wss.on('connection', async (clientWs, req) => {
    const reqUrl = new URL(req.url || '/api/live/voice', 'http://localhost');
    let activeDeviceId = reqUrl.searchParams.get('deviceId')?.trim() || 'ESP32-S3-SENTRA-001';
    let cameraSource = reqUrl.searchParams.get('source')?.trim() || 'browser_camera';
    const navEngine = new PersistentNavigationEngine();
    const frameProcessor = new LatestFrameProcessor(4000);
    let browserVideoSeq = 0;
    let lastInsufficientNoticeAt = 0;
    let lastGuidanceTickAt = 0;
    const requestedVoice = reqUrl.searchParams.get('voice')?.trim() || process.env.SENTRA_LIVE_VOICE || 'Zephyr';
    const voiceName: LiveVoicePersona = (ALLOWED_LIVE_VOICES as readonly string[]).includes(requestedVoice)
      ? (requestedVoice as LiveVoicePersona)
      : 'Zephyr';

    if (!isGeminiApiKeyConfigured()) {
      clientWs.send(
        JSON.stringify({
          type: 'error',
          code: 'MISSING_API_KEY',
          message: 'GEMINI_API_KEY is not configured on the server for Live API conversations.',
        })
      );
      clientWs.close(1011, 'GEMINI_API_KEY missing');
      return;
    }

    const ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY!.trim(),
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const liveModel = resolveLiveModelName();
    let session: Awaited<ReturnType<typeof ai.live.connect>> | null = null;
    let closed = false;
    let lastVideoSentAt = 0;
    let lastPushedWearableFrameAt = 0;
    let criticalObstacleLatched = false;
    let insufficientNoticeSent = false;
    let browserMemories: Array<{ label: string; note: string; room: string }> = [];

    const sendJson = (payload: Record<string, unknown>) => {
      if (!closed && clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const navUnsubscribe = navEngine.subscribe((snap, transition) => {
      if (!transition) return;
      if (snap.state === 'NAVIGATING' || snap.state === 'IDLE') {
        insufficientNoticeSent = false;
      }
      if (snap.state === 'IDLE' || snap.state === 'ARRIVED') {
        criticalObstacleLatched = false;
      }
      const mappedEvent =
        transition.from === 'IDLE' && snap.state === 'REASSESSING'
          ? 'STARTED'
          : snap.state === 'IDLE'
          ? 'CANCELLED'
          : snap.state;
      sendJson({
        type: 'navigation_event',
        event: mappedEvent,
        state: snap.state,
        previousState: transition.from,
        destination: snap.destination,
        reason: transition.reason,
        interruptionCount: snap.interruptionCount,
        timestamp: transition.timestamp,
      });

      if (
        transition.from === 'REASSESSING' &&
        snap.state === 'NAVIGATING' &&
        snap.destination &&
        session &&
        !closed
      ) {
        lastGuidanceTickAt = Date.now();
        session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: `[REASSESSMENT CONFIRMED] Fresh visual view confirmed clear for destination "${snap.destination}". Resume concise step-by-step walking guidance.`,
                },
              ],
            },
          ],
          turnComplete: true,
        });
      }
    });

    try {
      session = await ai.live.connect({
        model: liveModel,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName } },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ functionDeclarations: sentraLiveTools }],
          systemInstruction: SENTRA_LIVE_SYSTEM_INSTRUCTION,
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              sendJson({ type: 'input_transcript', text: content.inputTranscription.text });
            }
            if (content?.outputTranscription?.text) {
              sendJson({ type: 'output_transcript', text: content.outputTranscription.text });
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                sendJson({ type: 'audio', data: part.inlineData.data });
              }
            }
            if (content?.interrupted) {
              sendJson({ type: 'interrupted' });
            }
            if (content?.turnComplete) {
              sendJson({ type: 'turn_complete' });
            }

            if (message.toolCall?.functionCalls?.length && session) {
              const functionResponses = message.toolCall.functionCalls.map((call) => {
                const args = (call.args || {}) as Record<string, unknown>;
                const targetId =
                  typeof args.deviceId === 'string' && args.deviceId.trim()
                    ? args.deviceId.trim()
                    : activeDeviceId;

                if (call.name === 'get_wearable_telemetry') {
                  const dev = params.gateway.getLiveState(targetId);
                  const fusion = evaluateSensorFusion(dev);
                  const frameStatus = params.gateway.getFrameStatus(targetId);
                  return {
                    id: call.id,
                    name: call.name,
                    response: {
                      connected: Boolean(dev?.connected),
                      deviceId: targetId,
                      sourceMode: dev?.sourceMode ?? 'disconnected',
                      batteryPercent: dev?.batteryPercent ?? null,
                      sensorFusion: fusion,
                      cameraFrameFresh: Boolean(frameStatus.frameAvailable && !frameStatus.stale),
                      cameraFrameAgeMs: frameStatus.frameAgeMs,
                    },
                  };
                }

                if (call.name === 'start_navigation') {
                  const dest = String(args.destination || '').trim().slice(0, 120);
                  if (dest) {
                    const snap = navEngine.startNavigation(dest, Date.now());
                    return {
                      id: call.id,
                      name: call.name,
                      response: {
                        ok: true,
                        state: snap.state,
                        destination: snap.destination,
                        instruction:
                          'Navigation started. Confirm the immediate path is clear from the latest frame before guiding step by step.',
                      },
                    };
                  }
                  return {
                    id: call.id,
                    name: call.name,
                    response: { ok: false, reason: 'Destination was empty.' },
                  };
                }

                if (call.name === 'stop_navigation') {
                  const rawStatus = String(args.status || 'cancelled').toLowerCase();
                  const prevDest = navEngine.getSnapshot().destination;
                  const snap =
                    rawStatus === 'arrived'
                      ? navEngine.markArrived()
                      : rawStatus === 'paused'
                      ? navEngine.pause('Paused by assistant')
                      : navEngine.cancel();
                  return {
                    id: call.id,
                    name: call.name,
                    response: { ok: true, state: snap.state, previousDestination: prevDest },
                  };
                }

                if (call.name === 'capture_wearable_snapshot') {
                  const action = params.gateway.enqueueCommand({
                    deviceId: targetId,
                    command: 'CAPTURE_FRAME',
                  });
                  sendJson({
                    type: 'hardware_event',
                    event: 'CAPTURE_FRAME',
                    deviceId: targetId,
                    queued: Boolean(action),
                  });
                  return {
                    id: call.id,
                    name: call.name,
                    response: action
                      ? { queued: true, actionId: action.id, deviceId: targetId }
                      : { queued: false, reason: 'Wearable device is not registered or connected.' },
                  };
                }

                if (call.name === 'recalibrate_imu') {
                  const action = params.gateway.enqueueCommand({
                    deviceId: targetId,
                    command: 'RECALIBRATE_IMU',
                  });
                  sendJson({
                    type: 'hardware_event',
                    event: 'RECALIBRATE_IMU',
                    deviceId: targetId,
                    queued: Boolean(action),
                  });
                  return {
                    id: call.id,
                    name: call.name,
                    response: action
                      ? { queued: true, actionId: action.id, deviceId: targetId }
                      : { queued: false, reason: 'Wearable device is not registered or connected.' },
                  };
                }

                if (call.name === 'save_contextual_memory') {
                  const label = String(args.label || 'Saved Location').slice(0, 120);
                  const note = String(args.note || 'Observed during live conversation.').slice(0, 1000);
                  const room = typeof args.room === 'string' && args.room.trim()
                    ? args.room.trim().slice(0, 80)
                    : 'Current Area';
                  const now = Date.now();
                  const memoryItem = {
                    id: `mem-${now}`,
                    label,
                    note,
                    room,
                    heading: null,
                    source: 'live_verified' as const,
                    timestamp: now,
                    at: new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                  };
                  params.store.addMemory(memoryItem);
                  browserMemories.unshift({ label, note, room });
                  sendJson({ type: 'memory_saved', memory: memoryItem });
                  return {
                    id: call.id,
                    name: call.name,
                    response: { saved: true, memory: memoryItem },
                  };
                }

                if (call.name === 'find_contextual_memory') {
                  const query = String(args.query || '').trim().toLowerCase().slice(0, 120);
                  const memories = [...browserMemories, ...params.store.listMemories()];
                  const matches = query ? memories.filter(item => `${item.label} ${item.note} ${item.room}`.toLowerCase().includes(query)).slice(0, 10) : [];
                  return { id: call.id, name: call.name, response: { matches } };
                }

                return {
                  id: call.id,
                  name: call.name,
                  response: { error: `Unknown tool: ${call.name}` },
                };
              });

              session.sendToolResponse({ functionResponses });
            }
          },
          onerror: (err: any) => {
            sendJson({
              type: 'error',
              code: 'LIVE_SESSION_ERROR',
              message: err?.message || 'Gemini Live stream error.',
            });
          },
          onclose: () => {
            if (!closed) {
              sendJson({ type: 'closed' });
              clientWs.close();
            }
          },
        },
      });

      const initialState = params.gateway.getLiveState(activeDeviceId);
      const initialFusion = evaluateSensorFusion(initialState);
      sendJson({
        type: 'connected',
        model: liveModel,
        voiceName,
        deviceId: activeDeviceId,
        hardwareConnected: Boolean(initialState?.connected),
        sensorFusion: initialFusion,
      });

    } catch (err: any) {
      navUnsubscribe();
      sendJson({
        type: 'error',
        code: 'LIVE_CONNECT_FAILED',
        message: err?.message || 'Failed to establish Gemini Live API session.',
      });
      clientWs.close(1011, 'Live connect failed');
      return;
    }

    // Periodic closed-loop hardware + perception sync
    const hwTimer = setInterval(() => {
      if (closed || !session) return;
      const now = Date.now();
      const dev = params.gateway.getLiveState(activeDeviceId);
      const fusion = evaluateSensorFusion(dev, now);

      let latestWearable: ReturnType<typeof params.gateway.getLatestFrame> | null = null;
      if (cameraSource === 'esp32_camera') {
        latestWearable = params.gateway.getLatestFrame(activeDeviceId, { excludeSimulator: true });
        const framePushIntervalMs = navEngine.getSnapshot().destination ? 1200 : 3000;
        if (
          latestWearable.available &&
          latestWearable.cameraConnected &&
          latestWearable.frame &&
          !latestWearable.stale &&
          latestWearable.frame.receivedAt > lastPushedWearableFrameAt
        ) {
          const frameHash = crypto.createHash('sha1').update(latestWearable.frame.buffer).digest('hex');
          const decision = frameProcessor.ingest(
            {
              sequence: latestWearable.frame.sequence,
              captureTimestampMs: latestWearable.frame.receivedAt,
              receivedTimestampMs: now,
              sizeBytes: latestWearable.frame.sizeBytes,
              contentHash: frameHash,
            },
            now
          );
          lastPushedWearableFrameAt = latestWearable.frame.receivedAt;
          if (decision.accepted && now - lastVideoSentAt >= framePushIntervalMs) {
            lastVideoSentAt = now;
            session.sendRealtimeInput({
              video: {
                data: latestWearable.frame.buffer.toString('base64'),
                mimeType: 'image/jpeg',
              },
            });
          }
        }
      }

      let effectiveCameraStatus = fusion.cameraStatus;
      let effectiveFrameAgeMs: number | null = dev?.frameAgeMs ?? null;
      let latestFrameTimestamp: number | null = dev?.frameTimestamp ?? null;

      if (cameraSource === 'browser_camera') {
        const latestFresh = frameProcessor.getLatestFreshFrame(now);
        effectiveCameraStatus = latestFresh.fresh
          ? 'valid'
          : latestFresh.ageMs !== null
          ? 'stale'
          : 'unavailable';
        effectiveFrameAgeMs = latestFresh.ageMs;
        latestFrameTimestamp = latestFresh.frame?.captureTimestampMs ?? null;
      } else if (cameraSource === 'esp32_camera' && latestWearable) {
        effectiveCameraStatus =
          latestWearable.available && latestWearable.cameraConnected && !latestWearable.stale
            ? 'valid'
            : fusion.cameraStatus;
        effectiveFrameAgeMs = latestWearable.ageMs;
        latestFrameTimestamp = latestWearable.frame?.receivedAt ?? null;
      }

      const confidence = evaluatePerceptionConfidence({
        fusion: { ...fusion, cameraStatus: effectiveCameraStatus },
        frameAgeMs: effectiveFrameAgeMs,
        maxFreshFrameAgeMs: 4000,
      });

      const hazardReason =
        fusion.forwardObstruction === 'critical' && fusion.forwardDistanceCm !== null
          ? `Obstacle at ${Math.round(fusion.forwardDistanceCm)} cm`
          : null;

      const navSnap = navEngine.updatePerception({
        now,
        hazardLevel: fusion.forwardObstruction,
        hazardReason,
        visualFresh: effectiveCameraStatus === 'valid',
        frameTimestamp: latestFrameTimestamp,
        allowDirectionalGuidance: confidence.allowDirectionalGuidance,
      });

      const isCriticalNow =
        Boolean(dev?.connected) &&
        fusion.forwardStatus === 'valid' &&
        fusion.forwardObstruction === 'critical';
      const criticalClearThreshold = (dev?.runtimeConfig?.proximityCriticalCm ?? 45) + 15;
      if (
        !navSnap.destination ||
        !dev?.connected ||
        fusion.forwardStatus !== 'valid' ||
        (!isCriticalNow &&
          (fusion.forwardDistanceCm === null ||
            fusion.forwardDistanceCm >= criticalClearThreshold))
      ) {
        criticalObstacleLatched = false;
      }

      if (navSnap.destination && isCriticalNow && !criticalObstacleLatched) {
        criticalObstacleLatched = true;
        sendJson({
          type: 'hardware_event',
          event: 'PROXIMITY_CRITICAL',
          distanceCm: fusion.forwardDistanceCm,
          deviceId: activeDeviceId,
          activeDestination: navSnap.destination,
        });
        const distLabel =
          fusion.forwardDistanceCm !== null ? `${Math.round(fusion.forwardDistanceCm)} cm` : 'close range';
        session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: `[URGENT OBSTACLE STOP] Forward distance sensor detected an obstacle at ${distLabel} while guiding the user to "${navSnap.destination}". Say "Stop!" once, briefly state the obstacle, and stay quiet until the obstacle clears and a fresh camera frame arrives.`,
                },
              ],
            },
          ],
          turnComplete: true,
        });
      }

      if (navSnap.destination) {
        if (
          navSnap.state === 'NAVIGATING' &&
          confidence.allowDirectionalGuidance &&
          now - lastGuidanceTickAt >= 4500
        ) {
          lastGuidanceTickAt = now;
          const sensorContext = `[LIVE SENSOR SNAPSHOT] ${fusion.summaryText} | Obstruction: ${fusion.forwardObstruction} | Confidence: ${confidence.score} (${confidence.tier}) | Connected: ${fusion.deviceConnected ? 'yes' : 'no'}`;
          session.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[CONTINUOUS WALKING GUIDANCE TICK] Destination: "${navSnap.destination}". ${sensorContext}. Give 1 short, calm live walking update based strictly on the latest camera frame and sensor readings: report any real-time obstacle or confirm the next safe step. If arrived, call stop_navigation.`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
        } else if (
          navSnap.state === 'REASSESSING' &&
          !confidence.allowDirectionalGuidance &&
          !insufficientNoticeSent &&
          now - lastInsufficientNoticeAt >= 15000
        ) {
          insufficientNoticeSent = true;
          lastInsufficientNoticeAt = now;
          const reasonSummary = confidence.reasons.join(' ') || 'Fresh clear visual information unavailable.';
          session.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[PERCEPTION CONFIDENCE INSUFFICIENT] Destination: "${navSnap.destination}". ${reasonSummary} Do NOT give directional instructions; briefly ask the user to pause until fresh visual confirmation arrives.`,
                  },
                ],
              },
            ],
            turnComplete: true,
          });
        }
      }
    }, 1000);

    clientWs.on('message', (rawData) => {
      if (closed || !session) return;
      try {
        const msg = JSON.parse(rawData.toString()) as {
          type?: string;
          data?: string;
          text?: string;
          deviceId?: string;
          source?: string;
          memories?: unknown;
          sequence?: number;
          captureTimestampMs?: number;
          force?: boolean;
          action?: string;
          reason?: string;
        };

        if (msg.type === 'memory_context' && Array.isArray(msg.memories)) {
          browserMemories = msg.memories.slice(0, 100).filter((item: any) => item && typeof item.label === 'string' && typeof item.note === 'string')
            .map((item: any) => ({ label: item.label.slice(0, 120), note: item.note.slice(0, 1000), room: typeof item.room === 'string' ? item.room.slice(0, 80) : '' }));
          return;
        }

        if (msg.type === 'navigation_control') {
          const action = String(msg.action || '').toLowerCase();
          if (action === 'pause') {
            navEngine.pause(typeof msg.reason === 'string' && msg.reason.trim() ? msg.reason.trim() : 'Paused by client fail-safe');
          } else if (action === 'resume') {
            navEngine.resume();
          } else if (action === 'cancel') {
            navEngine.cancel();
          }
          return;
        }

        if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data.length > 0) {
          session.sendRealtimeInput({
            audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
          });
          return;
        }

        if (msg.type === 'video' && typeof msg.data === 'string' && msg.data.length > 0) {
          const now = Date.now();
          const contentHash = crypto.createHash('sha1').update(msg.data).digest('hex');
          const seq =
            typeof msg.sequence === 'number' && Number.isInteger(msg.sequence) && msg.sequence > 0
              ? msg.sequence
              : ++browserVideoSeq;
          const captureTs =
            typeof msg.captureTimestampMs === 'number' && Number.isFinite(msg.captureTimestampMs)
              ? msg.captureTimestampMs
              : now;
          const decision = frameProcessor.ingest(
            {
              sequence: seq,
              captureTimestampMs: captureTs,
              receivedTimestampMs: now,
              sizeBytes: msg.data.length,
              contentHash,
            },
            now
          );
          if (!msg.force && !decision.accepted) {
            return;
          }
          const minVideoIntervalMs = navEngine.getSnapshot().destination ? 1200 : 2900;
          if (msg.force || now - lastVideoSentAt >= minVideoIntervalMs) {
            lastVideoSentAt = now;
            session.sendRealtimeInput({
              video: { data: msg.data, mimeType: 'image/jpeg' },
            });
          }
          return;
        }

        if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
          const now = Date.now();
          const dev = params.gateway.getLiveState(activeDeviceId);
          const fusion = evaluateSensorFusion(dev, now);
          const navState = navEngine.getSnapshot().state;
          const browserFresh = frameProcessor.getLatestFreshFrame(now);
          const cameraDesc =
            cameraSource === 'browser_camera'
              ? browserFresh.fresh
                ? `browser_camera (fresh frame age ${browserFresh.ageMs ?? 0} ms)`
                : 'browser_camera (live video stream)'
              : `esp32_camera (${fusion.cameraStatus})`;
          const sensorContext = fusion.deviceConnected
            ? `[LIVE SENSOR SNAPSHOT] Forward VL53L0X: ${fusion.forwardStatus === 'valid' && fusion.forwardDistanceCm !== null ? `${Math.round(fusion.forwardDistanceCm)} cm (${fusion.forwardObstruction})` : fusion.forwardStatus} | IMU: ${fusion.imuStatus} | Camera: ${cameraDesc} | NavState: ${navState}`
            : `[LIVE CONTEXT] Camera: ${cameraDesc} | Wearable ESP32-S3: disconnected | NavState: ${navState}`;
          session.sendClientContent({
            turns: [
              {
                role: 'user',
                parts: [{ text: `${sensorContext}\nUser request: ${msg.text.trim()}` }],
              },
            ],
            turnComplete: true,
          });
          return;
        }

        if (msg.type === 'set_source') {
          const nextDeviceId = typeof msg.deviceId === 'string' && msg.deviceId.trim() ? msg.deviceId.trim() : activeDeviceId;
          const nextSource = typeof msg.source === 'string' ? msg.source : cameraSource;
          if (nextDeviceId !== activeDeviceId || nextSource !== cameraSource) {
            frameProcessor.reset();
            browserVideoSeq = 0;
            lastPushedWearableFrameAt = 0;
          }
          activeDeviceId = nextDeviceId;
          cameraSource = nextSource;
          const dev = params.gateway.getLiveState(activeDeviceId);
          sendJson({
            type: 'hardware_state',
            deviceId: activeDeviceId,
            connected: Boolean(dev?.connected),
            sensorFusion: evaluateSensorFusion(dev),
          });
        }
      } catch {
        // Ignore malformed client WebSocket JSON packets
      }
    });

    clientWs.on('close', () => {
      closed = true;
      clearInterval(hwTimer);
      navUnsubscribe();
      try {
        session?.close();
      } catch {}
      session = null;
    });
  });

  return wss;
}
