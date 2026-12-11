import express from 'express';
import dotenv from 'dotenv';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SentraEventStore } from './server/eventStore';
import { DeviceGateway } from './server/deviceGateway';
import { AudioReplyStore } from './server/audio/audioReplyStore';
import { processWearableVoiceTurn } from './server/audio/voiceTurnService';
import { attachLiveVoiceWebSocket, resolveLiveModelName } from './server/liveVoiceGateway';
import { accessRequired, createAccessCookie, hasAccess, sameOrigin, validOperatorToken } from './server/access';
import {
  getConfiguredModel,
  getLastWorkingModel,
  isGeminiApiKeyConfigured,
  runGeminiDiagnostic,
  runSentraAnalysis,
  SUPPORTED_MODELS,
  validateConfiguredModel,
} from './server/geminiService';
import {
  AckActionsSchema,
  AnalyzeRequestSchema,
  decodeBase64Image,
  DeviceCommandSchema,
  DeviceConfigUpdateSchema,
  DeviceRegistrationSchema,
  MAX_AUDIO_UPLOAD_BYTES,
  MAX_FRAME_BYTES,
  MemoryCreateSchema,
  parseAndAdaptTelemetry,
  validateJpegBuffer,
  validateWavBuffer,
} from './server/validation';
import { evaluateSensorFusion } from './src/utils/sensorFusion';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);

function extractBearerOrHeaderToken(req: express.Request): string | undefined {
  const headerToken = req.header('x-device-token');
  if (headerToken && headerToken.trim()) return headerToken.trim();
  const auth = req.header('authorization');
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return undefined;
}

function requireOperatorAuth(req: express.Request): { ok: true } | { ok: false; status: number; error: string } {
  const opToken = process.env.SENTRA_OPERATOR_TOKEN?.trim();
  if (!opToken) {
    return {
      ok: false,
      status: 503,
      error:
        'Operator credentials (SENTRA_OPERATOR_TOKEN) are not configured on the server; administrative registration, simulator, and event-clear actions are disabled.',
    };
  }
  const opHeader = req.header('x-operator-token')?.trim();
  if (hasAccess(req) && accessRequired()) return { ok: true };
  const provided = opHeader || extractBearerOrHeaderToken(req);
  if (!provided || provided !== opToken) {
    return {
      ok: false,
      status: 401,
      error: 'Operator authentication required. Provide valid X-Operator-Token or Authorization: Bearer <token>.',
    };
  }
  return { ok: true };
}

function isSimulatorAllowed(
  req: express.Request,
  gateway: DeviceGateway
): { allowed: boolean; status?: number; reason?: string } {
  if (!gateway.isSimulatorEnabled()) {
    return { allowed: false, status: 403, reason: 'Simulator endpoints are disabled (SENTRA_SIMULATOR_ENABLED=false).' };
  }
  const simHeader = req.header('x-sentra-simulator');
  if (simHeader !== 'true') {
    return { allowed: false, status: 403, reason: 'Missing X-Sentra-Simulator: true confirmation header.' };
  }
  const opAuth = requireOperatorAuth(req);
  if (!opAuth.ok) {
    return { allowed: false, status: opAuth.status, reason: opAuth.error };
  }
  return { allowed: true };
}

export function createSentraApp(options?: {
  dbPath?: string;
  heartbeatTimeoutMs?: number;
  cameraPairings?: Record<string, string> | string;
}) {
  const app = express();
  app.set('trust proxy', 1);
  const store = new SentraEventStore(options?.dbPath);
  const gateway = new DeviceGateway(store, options?.heartbeatTimeoutMs, options?.cameraPairings);

  // Raw binary JPEG parser specifically for ESP32-S3 binary uploads
  app.use(
    '/api/device/frame',
    express.raw({
      type: ['image/jpeg', 'application/octet-stream'],
      limit: MAX_FRAME_BYTES + 1024,
    })
  );

  // Raw binary WAV parser for ESP32-S3 audio utterances
  app.use(
    '/api/device/audio/utterance',
    express.raw({
      type: ['audio/wav', 'audio/x-wav', 'application/octet-stream'],
      limit: MAX_AUDIO_UPLOAD_BYTES + 1024,
    })
  );

  const audioReplyStore = new AudioReplyStore();
  const lastProcessedAudioSequence = new Map<string, number>();
  const lastProcessedAudioBootSession = new Map<string, string>();
  const activeVoiceTurns = new Set<string>();
  let audioOwnershipMode: 'browser' | 'wearable' | 'test' = 'wearable';

  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '15mb' }));

  const loginAttempts = new Map<string, { count: number; until: number }>();
  app.get('/api/access', (req, res) => res.set('Cache-Control', 'no-store').json({ required: accessRequired(), authenticated: hasAccess(req) }));
  app.post('/api/access', (req, res) => {
    if (!sameOrigin(req)) return res.status(403).json({ ok: false });
    const key = req.ip || 'unknown';
    const now = Date.now();
    for (const [ip, attempt] of loginAttempts) if (attempt.until <= now) loginAttempts.delete(ip);
    const attempt = loginAttempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 };
    if (attempt.count >= 10) return res.status(429).json({ ok: false, error: 'Too many attempts. Try again later.' });
    if (typeof req.body?.token !== 'string' || !validOperatorToken(req.body.token.trim())) {
      attempt.count++;
      loginAttempts.set(key, attempt);
      return res.status(401).json({ ok: false, error: 'Incorrect access code.' });
    }
    loginAttempts.delete(key);
    res.setHeader('Set-Cookie', createAccessCookie());
    return res.set('Cache-Control', 'no-store').json({ ok: true });
  });

  // Hardware routes authenticate their own device tokens; all other API access
  // requires the browser session on production deployments.
  app.use('/api', (req, res, next) => {
    const hardware = (req.method === 'POST' && ['/device/telemetry', '/device/frame', '/device/ack', '/device/audio/utterance'].includes(req.path)) ||
      (req.method === 'GET' && (req.path === '/device/poll' || req.path.startsWith('/device/audio/reply/')));
    if (req.path === '/health' || hardware) return next();
    if (!sameOrigin(req) || !hasAccess(req)) return res.status(401).json({ ok: false, error: 'SENTRA access required.' });
    return next();
  });

  // -------------------------------------------------------------
  // SYSTEM HEALTH
  // -------------------------------------------------------------
  app.get('/api/health', (req, res) => {
    if (accessRequired() && !hasAccess(req)) {
      return res.json({ status: store.isAvailable() ? 'ok' : 'degraded' });
    }
    const primary = gateway.getLiveState();
    const now = Date.now();
    const dbOk = store.isAvailable();
    const modelValidation = validateConfiguredModel();
    res.json({
      status: dbOk ? 'ok' : 'degraded',
      name: 'SENTRA Assistive Vision Companion',
      databaseAvailable: dbOk,
      databaseError: store.getError(),
      hasApiKey: isGeminiApiKeyConfigured(),
      configuredModel: getConfiguredModel(),
      rawConfiguredModel: modelValidation.rawConfiguredModel,
      modelConfigValid: modelValidation.valid,
      modelConfigError: modelValidation.errorMessage,
      supportedModels: [...SUPPORTED_MODELS],
      liveModel: resolveLiveModelName(),
      lastWorkingModel: getLastWorkingModel(),
      operatorAuthConfigured: Boolean(process.env.SENTRA_OPERATOR_TOKEN?.trim()),
      simulatorEnabled: gateway.isSimulatorEnabled(),
      deviceAuthRequired: true,
      heartbeatTimeoutMs: gateway.getHeartbeatTimeoutMs(),
      wearableConnected: Boolean(primary?.connected),
      wearableSourceMode: primary?.sourceMode ?? 'disconnected',
      lastTelemetryAgeMs:
        primary?.lastTelemetryAt != null ? Math.max(0, now - primary.lastTelemetryAt) : null,
      lastFrameAgeMs: primary?.frameAgeMs ?? null,
      cameraPairings: gateway.getCameraPairings(),
    });
  });

  app.post('/api/gemini/diagnostic', async (_req, res) => {
    const diagnostic = await runGeminiDiagnostic();
    return res.json(diagnostic);
  });

  // -------------------------------------------------------------
  // HARDWARE GATEWAY (READ-ONLY FOR DASHBOARD, SSE, AUTHED WRITES)
  // -------------------------------------------------------------
  app.get('/api/device/status', (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    const telemetry = gateway.getLiveState(deviceId);
    const devices = gateway.listLiveStates();
    const deviceConfig = gateway.getDeviceConfig(deviceId);
    const sensorFusion = evaluateSensorFusion(telemetry);
    res.json({
      ok: true,
      telemetry,
      devices,
      deviceConfig,
      sensorFusion,
      pendingActionsCount: telemetry?.pendingActionsCount ?? 0,
    });
  });

  app.get('/api/device/config', (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    return res.json({
      ok: true,
      deviceId: deviceId || gateway.getLiveState()?.deviceId || 'ESP32-S3-SENTRA-001',
      config: gateway.getDeviceConfig(deviceId),
    });
  });

  app.post('/api/device/config', (req, res) => {
    const opAuth = requireOperatorAuth(req);
    if (!opAuth.ok) {
      return res.status(opAuth.status).json({ ok: false, error: opAuth.error });
    }
    const parsed = DeviceConfigUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }
    const { deviceId, ...patch } = parsed.data;
    const updated = gateway.updateDeviceConfig(deviceId, patch);
    return res.json({
      ok: updated.ok,
      deviceId,
      config: updated.config,
      queuedActionId: updated.action?.id ?? null,
    });
  });

  app.post('/api/device/command', (req, res) => {
    const opAuth = requireOperatorAuth(req);
    if (!opAuth.ok) {
      return res.status(opAuth.status).json({ ok: false, error: opAuth.error });
    }
    const parsed = DeviceCommandSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }
    const action = gateway.enqueueCommand(parsed.data);
    if (!action) {
      return res.status(404).json({ ok: false, error: `Device "${parsed.data.deviceId}" is not registered.` });
    }
    return res.json({ ok: true, deviceId: parsed.data.deviceId, action });
  });

  app.get('/api/device/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    gateway.addSseClient(res);

    // Send initial snapshot immediately
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        devices: gateway.listLiveStates(),
        telemetry: gateway.getLiveState(),
      })}\n\n`
    );

    const keepalive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepalive);
        gateway.removeSseClient(res);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      gateway.removeSseClient(res);
    });
  });

  app.post('/api/device/register', (req, res) => {
    const opAuth = requireOperatorAuth(req);
    if (!opAuth.ok) {
      return res.status(opAuth.status).json({ ok: false, error: opAuth.error });
    }

    const parsed = DeviceRegistrationSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }

    if (parsed.data.deviceId.startsWith('SIM-')) {
      return res.status(400).json({
        ok: false,
        error: 'Device IDs starting with "SIM-" are reserved for the simulator.',
      });
    }

    const reg = gateway.registerDevice({
      deviceId: parsed.data.deviceId,
      name: parsed.data.name,
      capabilities: parsed.data.capabilities,
      isSimulator: false,
    });

    return res.status(201).json({
      ok: true,
      deviceId: reg.deviceId,
      provisionedToken: reg.provisionedToken,
      note: 'Store this provisioned device token securely; it is never returned again.',
    });
  });

  app.post('/api/device/telemetry', (req, res) => {
    const token = extractBearerOrHeaderToken(req);
    const bodyDeviceId =
      req.body && typeof req.body.deviceId === 'string' ? req.body.deviceId : 'ESP32-S3-SENTRA-001';

    if (!gateway.authenticateHardwareToken(token, bodyDeviceId)) {
      return res.status(401).json({
        ok: false,
        error: 'Unauthorized. Provide valid X-Device-Token or Authorization: Bearer <token>.',
      });
    }

    const existing = gateway.getLiveState(bodyDeviceId);
    const fallbackSeq = existing?.lastSequence != null ? existing.lastSequence + 1 : 0;
    const adapted = parseAndAdaptTelemetry(req.body, fallbackSeq, bodyDeviceId);
    if (!adapted.ok) {
      return res.status(400).json({ ok: false, error: adapted.error });
    }

    const result = gateway.ingestTelemetry(adapted.payload, 'hardware');
    if (!result.accepted) {
      return res.status(200).json({
        ok: true,
        accepted: false,
        reason: result.reason,
        state: result.state,
      });
    }

    return res.json({
      ok: true,
      accepted: true,
      isLegacyAdapted: adapted.isLegacyAdapted,
      state: result.state,
      triggeredAlerts: result.triggeredAlerts,
      serverTimestamp: Date.now(),
    });
  });

  app.post('/api/device/frame', (req, res) => {
    const token = extractBearerOrHeaderToken(req);
    const queryDeviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    const headerDeviceId = req.header('x-device-id');
    const bodyDeviceId =
      !Buffer.isBuffer(req.body) && req.body && typeof req.body.deviceId === 'string'
        ? req.body.deviceId
        : undefined;
    const deviceId = (queryDeviceId || headerDeviceId || bodyDeviceId || 'ESP32-S3-SENTRA-001').trim();

    if (!gateway.authenticateHardwareToken(token, deviceId)) {
      return res.status(401).json({
        ok: false,
        error: 'Unauthorized. Provide valid X-Device-Token or Authorization: Bearer <token>.',
      });
    }

    const seqRaw =
      typeof req.query.sequence === 'string'
        ? Number(req.query.sequence)
        : req.header('x-frame-sequence')
        ? Number(req.header('x-frame-sequence'))
        : !Buffer.isBuffer(req.body) && req.body?.sequence !== undefined
        ? Number(req.body.sequence)
        : undefined;
    const sequence = seqRaw !== undefined && Number.isInteger(seqRaw) && seqRaw >= 0 ? seqRaw : undefined;

    let jpegBuffer: Buffer | null = null;
    if (Buffer.isBuffer(req.body)) {
      const check = validateJpegBuffer(req.body);
      if (!check.ok) {
        return res.status(400).json({ ok: false, error: check.error });
      }
      jpegBuffer = check.buffer;
    } else if (req.body && typeof req.body.frame === 'string') {
      const decoded = decodeBase64Image(req.body.frame, ['image/jpeg']);
      if (!decoded.ok) {
        return res.status(400).json({ ok: false, error: decoded.error });
      }
      jpegBuffer = decoded.buffer;
    } else {
      return res.status(400).json({
        ok: false,
        error: 'Send binary image/jpeg body or JSON { frame: "data:image/jpeg;base64,..." }.',
      });
    }

    const rawBootSession =
      req.header('x-boot-session') ||
      (typeof req.query.bootSession === 'string' ? req.query.bootSession : undefined) ||
      (!Buffer.isBuffer(req.body) && req.body && typeof req.body.bootSession === 'string'
        ? req.body.bootSession
        : undefined);
    const bootSession = rawBootSession ? rawBootSession.trim().slice(0, 64) || undefined : undefined;

    const capTsRaw =
      req.header('x-capture-timestamp-ms')
        ? Number(req.header('x-capture-timestamp-ms'))
        : typeof req.query.captureTimestampMs === 'string'
        ? Number(req.query.captureTimestampMs)
        : !Buffer.isBuffer(req.body) && req.body?.captureTimestampMs !== undefined
        ? Number(req.body.captureTimestampMs)
        : undefined;
    const captureTimestampMs =
      capTsRaw !== undefined && Number.isFinite(capTsRaw) && capTsRaw >= 0
        ? Math.floor(capTsRaw)
        : undefined;

    const result = gateway.ingestFrame({
      deviceId,
      buffer: jpegBuffer,
      sequence,
      bootSessionId: bootSession,
      captureTimestampMs,
      sourceMode: 'hardware',
    });

    if (!result.ok) {
      return res.status(409).json({ ok: false, error: result.error });
    }

    if (req.header('Prefer') === 'return=minimal') {
      return res.status(204).end();
    }

    return res.json({
      ok: true,
      status: result.status,
    });
  });

  app.get('/api/device/frame/status', (req, res) => {
    const deviceId =
      (typeof req.query.deviceId === 'string' ? req.query.deviceId : gateway.getLiveState()?.deviceId) ||
      'ESP32-S3-SENTRA-001';
    return res.json(gateway.getFrameStatus(deviceId));
  });

  app.get('/api/device/frame/stream', (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : 'ESP32-S3-SENTRA-001';
    res.set({
      'Content-Type': 'multipart/x-mixed-replace; boundary=sentra',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    let lastFrame: Buffer | null = null;
    const idle = setTimeout(() => res.end(), 6000);
    const sendLatest = () => {
      if (res.writableNeedDrain || res.destroyed || res.writableEnded) return;
      const latest = gateway.getLatestFrame(deviceId);
      if (!latest.frame || latest.stale || latest.frame.buffer === lastFrame) return;
      const { buffer, sequence, receivedAt } = latest.frame;
      lastFrame = buffer;
      idle.refresh();
      const headers = `--sentra\r\nContent-Type: image/jpeg\r\nContent-Length: ${buffer.length}\r\nX-Frame-Sequence: ${sequence}\r\nX-Frame-Timestamp: ${receivedAt}\r\n\r\n`;
      res.write(headers);
      res.write(buffer);
      res.write('\r\n');
    };
    const unsubscribe = gateway.onFrame(deviceId, sendLatest);
    res.on('drain', sendLatest);
    res.on('close', () => {
      clearTimeout(idle);
      unsubscribe();
      res.off('drain', sendLatest);
    });
    sendLatest();
  });

  app.get('/api/device/frame/latest', (req, res) => {
    const deviceId =
      (typeof req.query.deviceId === 'string' ? req.query.deviceId : gateway.getLiveState()?.deviceId) ||
      'ESP32-S3-SENTRA-001';
    const latest = gateway.getLatestFrame(deviceId);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

    if (!latest.available || !latest.cameraConnected || !latest.frame) {
      return res.status(404).json({
        ok: false,
        error: 'No live frame available for device.',
        deviceId,
        cameraDeviceId: latest.sourceDeviceId,
      });
    }

    if (latest.stale && req.query.rejectStale === 'true') {
      return res.status(410).json({
        ok: false,
        error: 'Latest frame is stale.',
        deviceId,
        cameraDeviceId: latest.sourceDeviceId,
        frameAgeMs: latest.ageMs,
      });
    }

    res.setHeader('Content-Type', latest.frame.mimeType);
    res.setHeader('X-Device-Id', deviceId);
    res.setHeader('X-Camera-Device-Id', latest.sourceDeviceId);
    res.setHeader('X-Frame-Sequence', String(latest.frame.sequence));
    res.setHeader('X-Frame-Timestamp', String(latest.frame.receivedAt));
    res.setHeader('X-Frame-Age-Ms', String(latest.ageMs ?? 0));
    res.setHeader('X-Frame-Stale', String(latest.stale));
    return res.send(latest.frame.buffer);
  });

  app.get('/api/device/poll', (req, res) => {
    const deviceId =
      (typeof req.query.deviceId === 'string' ? req.query.deviceId : 'ESP32-S3-SENTRA-001').trim();
    const token = extractBearerOrHeaderToken(req);
    if (!gateway.authenticateHardwareToken(token, deviceId)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized device poll.' });
    }
    const actions = gateway.pollPendingActions(deviceId);
    const config = gateway.getDeviceConfig(deviceId);
    return res.json({ ok: true, deviceId, actions, config });
  });

  app.post('/api/device/ack', (req, res) => {
    const parsed = AckActionsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: 'Invalid ack payload.' });
    }
    const token = extractBearerOrHeaderToken(req);
    if (!gateway.authenticateHardwareToken(token, parsed.data.deviceId)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized device ack.' });
    }
    const acknowledged = gateway.acknowledgeActions(parsed.data.deviceId, parsed.data.actionIds);
    return res.json({ ok: true, acknowledged });
  });

  // -------------------------------------------------------------
  // HARDWARE AUDIO / WM8960 HEADSET ROUTES
  // -------------------------------------------------------------
  app.post('/api/device/audio/utterance', async (req, res) => {
    const token = extractBearerOrHeaderToken(req);
    const deviceId = (
      req.header('x-device-id') ||
      (typeof req.query.deviceId === 'string' ? req.query.deviceId : '') ||
      req.body?.deviceId ||
      'ESP32-S3-SENTRA-001'
    )
      .toString()
      .trim();

    if (!gateway.authenticateHardwareToken(token, deviceId)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized hardware audio upload.' });
    }

    const seqHeader = req.header('x-sequence') || req.query.sequence || req.body?.sequence;
    const sequence = Number.parseInt(String(seqHeader ?? '0'), 10);
    if (!Number.isFinite(sequence) || sequence < 0) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid recording sequence: must be a non-negative integer.',
      });
    }

    // Support per-boot session IDs so ESP32-S3 reboots resetting sequence to 1 never trigger 409
    const rawAudioBootSession =
      req.header('x-boot-session') ||
      (typeof req.query.bootSession === 'string' ? req.query.bootSession : undefined);
    const audioBootSession = rawAudioBootSession ? rawAudioBootSession.trim().slice(0, 64) || undefined : undefined;
    const prevAudioBootSession = lastProcessedAudioBootSession.get(deviceId);
    const isNewAudioBootSession = Boolean(audioBootSession && audioBootSession !== prevAudioBootSession);

    // Prevent duplicate or out-of-order processing of recording sequences within the same boot session
    const lastSeq = isNewAudioBootSession ? 0 : (lastProcessedAudioSequence.get(deviceId) ?? 0);
    if (sequence > 0 && sequence <= lastSeq) {
      return res.status(409).json({
        ok: false,
        error: 'Duplicate or out-of-order audio recording sequence rejected.',
        sequence,
        lastSequence: lastSeq,
      });
    }

    // Check concurrency: prevent overlapping voice turns for the same device
    if (activeVoiceTurns.has(deviceId)) {
      return res.status(429).json({
        ok: false,
        deviceId,
        error: 'A voice turn is already actively processing for this device.',
      });
    }

    let wavBuffer: Buffer | undefined;
    let rawTranscript: string | undefined;

    if (Buffer.isBuffer(req.body)) {
      wavBuffer = req.body;
    } else if (req.body && typeof req.body === 'object') {
      if (typeof req.body.wavBase64 === 'string') {
        wavBuffer = Buffer.from(req.body.wavBase64, 'base64');
      }
      if (typeof req.body.transcript === 'string') {
        rawTranscript = req.body.transcript;
      }
    }

    if (!wavBuffer && !rawTranscript) {
      return res.status(400).json({
        ok: false,
        error: 'Expected binary audio/wav body or JSON with wavBase64 or transcript.',
      });
    }

    // Restrict direct transcript submission to operator or authorized testbench/simulator
    if (!wavBuffer && rawTranscript) {
      const opAuth = requireOperatorAuth(req);
      const isSim = isSimulatorAllowed(req, gateway);
      if (!opAuth.ok && !isSim.allowed) {
        return res.status(403).json({
          ok: false,
          error: 'Direct transcript submission without WAV audio requires operator or simulator authorization.',
        });
      }
    }

    if (wavBuffer) {
      const wavCheck = validateWavBuffer(wavBuffer, {
        expectedChannels: 1,
        expectedSampleRate: 16000,
        maxDurationMs: 8000,
      });
      if (!wavCheck.valid) {
        return res.status(400).json({
          ok: false,
          error: wavCheck.error || 'Invalid WAV audio buffer.',
          durationMs: wavCheck.durationMs,
        });
      }
    }

    activeVoiceTurns.add(deviceId);
    lastProcessedAudioSequence.set(deviceId, sequence);
    if (audioBootSession) {
      lastProcessedAudioBootSession.set(deviceId, audioBootSession);
    }

    const triggerHeader = (req.header('x-audio-trigger') || '').toLowerCase().trim();
    const triggerSource = triggerHeader === 'ptt' ? 'ptt' : 'wake';

    try {
      const turnResult = await processWearableVoiceTurn({
        deviceId,
        sequence,
        wavBuffer,
        rawTranscript,
        triggerSource,
        gateway,
        store,
        audioReplyStore,
        apiKey: process.env.GEMINI_API_KEY,
      });

      return res.status(turnResult.ok ? 200 : 422).json(turnResult);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return res.status(500).json({
        ok: false,
        deviceId,
        sequence,
        status: 'failed',
        error: `Voice turn processing failed: ${message}`,
      });
    } finally {
      activeVoiceTurns.delete(deviceId);
    }
  });

  app.get('/api/device/audio/reply/:replyId', (req, res) => {
    const { replyId } = req.params;
    const token = extractBearerOrHeaderToken(req);

    // Look up reply in store
    const reply = audioReplyStore.getReply(replyId);
    if (!reply) {
      return res.status(404).json({ ok: false, error: 'Audio reply not found or expired.' });
    }

    // Require authentication: device token matching reply.deviceId OR operator credentials
    const opAuth = requireOperatorAuth(req);
    const isDevAuth = gateway.authenticateHardwareToken(token, reply.deviceId);
    if (!isDevAuth && !opAuth.ok) {
      return res.status(401).json({ ok: false, error: 'Unauthorized: Valid device token or operator credentials required to retrieve audio reply.' });
    }

    // If caller specified a deviceId query or header, verify it matches the reply's owner
    const callerDeviceId = (
      typeof req.query.deviceId === 'string' ? req.query.deviceId : req.header('x-device-id')
    )?.trim();
    if (callerDeviceId && callerDeviceId !== reply.deviceId) {
      return res.status(403).json({ ok: false, error: 'Device ID mismatch: you cannot retrieve another device\'s generated speech.' });
    }

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', String(reply.buffer.length));
    res.setHeader('X-Audio-Sample-Rate', String(reply.sampleRate));
    res.setHeader('X-Audio-Duration-Ms', String(reply.durationMs));
    res.setHeader('X-Device-Id', reply.deviceId);
    return res.send(reply.buffer);
  });

  app.get('/api/device/audio/status', (_req, res) => {
    return res.json({
      ok: true,
      codec: {
        name: 'Waveshare WM8960 Standalone Audio Board',
        inputFormat: 'PCM signed 16-bit little-endian Mono 16 kHz WAV',
        outputFormat: 'PCM signed 16-bit little-endian Mono 24 kHz WAV',
        sampleRate: 16000,
        channels: 1,
      },
      sttConfigured: isGeminiApiKeyConfigured(),
      sttModel: process.env.GEMINI_STT_MODEL || process.env.GEMINI_MODEL || 'gemini-3.5-transcribe',
      ttsConfigured: isGeminiApiKeyConfigured(),
      ttsModel: process.env.GEMINI_TTS_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash-lite-tts',
      activeRepliesCount: audioReplyStore.size(),
      lastTurnLatencyMs: null,
      lastTurnStatus: 'standby',
      ownershipMode: audioOwnershipMode,
    });
  });

  app.post('/api/device/audio/ownership', (req, res) => {
    // Require operator auth or device token to change ownership
    const opAuth = requireOperatorAuth(req);
    const token = extractBearerOrHeaderToken(req);
    const isDevAuth = token ? gateway.authenticateHardwareToken(token) : false;

    if (!opAuth.ok && !isDevAuth) {
      return res.status(401).json({
        ok: false,
        error: 'Unauthorized: Operator or valid device token required to change audio ownership.',
      });
    }

    const mode = req.body?.mode;
    if (mode === 'browser' || mode === 'wearable' || mode === 'test') {
      audioOwnershipMode = mode;
      gateway.broadcast('audio_ownership', { mode: audioOwnershipMode, timestamp: Date.now() });
      return res.json({ ok: true, mode: audioOwnershipMode });
    }
    return res.status(400).json({ ok: false, error: 'Invalid mode. Expected "browser", "wearable", or "test".' });
  });

  // -------------------------------------------------------------
  // PROTECTED DEVELOPER / TESTBENCH SIMULATOR ENDPOINTS
  // -------------------------------------------------------------
  app.post('/api/device/simulate', (req, res) => {
    const guard = isSimulatorAllowed(req, gateway);
    if (!guard.allowed) {
      return res.status(guard.status ?? 403).json({ ok: false, error: guard.reason });
    }

    const simId = 'SIM-ESP32-01';
    const current = gateway.getLiveState(simId);
    const nextSeq = current?.lastSequence != null ? current.lastSequence + 1 : 1;

    const hasDownwardSample =
      req.body?.downwardToF === true ||
      req.body?.downwardDistanceMm !== undefined ||
      req.body?.downwardCliffSensorMm !== undefined;
    const rawBody = {
      schemaVersion: 1,
      deviceId: simId,
      sequence: nextSeq,
      uptimeMs: (current?.uptimeMs ?? 0) + 1000,
      firmwareVersion: req.body?.firmwareVersion ?? 'sim-1.1.0',
      batteryPercent:
        req.body?.batteryPercent !== undefined
          ? req.body.batteryPercent
          : req.body?.batteryLevel !== undefined
          ? req.body.batteryLevel
          : current?.batteryPercent ?? 82,
      batteryVoltageV:
        req.body?.batteryVoltageV !== undefined
          ? req.body.batteryVoltageV
          : current?.batteryVoltageV ?? null,
      batteryCharging: req.body?.batteryCharging ?? false,
      earphoneConnected: req.body?.earphoneConnected ?? false,
      audioVolume: req.body?.audioVolume ?? 80,
      sensors: {
        forwardDistanceCm:
          req.body?.forwardDistanceCm !== undefined
            ? req.body.forwardDistanceCm
            : req.body?.forwardToFDistanceCm !== undefined
            ? req.body.forwardToFDistanceCm
            : current?.sensors.forwardDistanceCm ?? 150,
        downwardDistanceMm: hasDownwardSample
          ? req.body?.downwardDistanceMm ?? req.body?.downwardCliffSensorMm ?? null
          : null,
        headPitchDeg: req.body?.headPitchDeg ?? 0,
        imu: req.body?.imu ?? current?.sensors.imu ?? {
          ax: 0.02,
          ay: -0.01,
          az: 9.81,
          gx: 0.1,
          gy: -0.2,
          gz: 0.05,
          heading: null,
          calibrated: true,
        },
        vl53l5cx: req.body?.vl53l5cx ?? null,
      },
      capabilities: {
        camera: true,
        forwardToF: true,
        downwardToF: hasDownwardSample,
        imu: true,
        audioOutput: false,
        vl53l5cx: Boolean(req.body?.vl53l5cx?.available),
      },
    };

    const adapted = parseAndAdaptTelemetry(rawBody, nextSeq, simId);
    if (!adapted.ok) {
      return res.status(400).json({ ok: false, error: adapted.error });
    }

    const result = gateway.ingestTelemetry(adapted.payload, 'simulator');
    return res.json({
      ok: true,
      simulated: true,
      telemetry: result.state,
      triggeredAlerts: result.triggeredAlerts,
    });
  });

  app.post('/api/device/simulate/frame', (req, res) => {
    const guard = isSimulatorAllowed(req, gateway);
    if (!guard.allowed) {
      return res.status(guard.status ?? 403).json({ ok: false, error: guard.reason });
    }

    const simId = 'SIM-ESP32-01';
    if (!req.body || typeof req.body.frame !== 'string') {
      return res.status(400).json({ ok: false, error: 'Provide JSON { frame: "data:image/jpeg;base64,..." }.' });
    }
    const decoded = decodeBase64Image(req.body.frame, ['image/jpeg']);
    if (!decoded.ok) {
      return res.status(400).json({ ok: false, error: decoded.error });
    }
    const result = gateway.ingestFrame({
      deviceId: simId,
      buffer: decoded.buffer,
      sourceMode: 'simulator',
    });
    return res.json({ ok: result.ok, simulated: true, status: result.status });
  });

  // -------------------------------------------------------------
  // ANALYTICS, EVENTS, AND PERSISTENT CONTEXTUAL MEMORY
  // -------------------------------------------------------------
  app.get('/api/analytics', (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string' && req.query.deviceId.trim() ? req.query.deviceId.trim() : null;
    const rawRange = String(req.query.range || '24h');
    const range = (['1h', '24h', '7d', 'all'].includes(rawRange) ? rawRange : '24h') as
      | '1h'
      | '24h'
      | '7d'
      | 'all';
    const includeSimulated = req.query.includeSimulated === 'true';

    const summary = store.getAnalyticsSummary({ deviceId, range, includeSimulated });
    return res.json(summary);
  });

  app.get('/api/events', (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    const includeSimulated = req.query.includeSimulated === 'true';
    const limit = Number(req.query.limit || 50);
    const offset = Number(req.query.offset || 0);
    const data = store.querySensorEvents({ deviceId, includeSimulated, limit, offset });
    return res.json({ ok: true, ...data });
  });

  app.get('/api/events/export', (_req, res) => {
    res.setHeader('Content-Disposition', 'attachment; filename="sentra-events-export.json"');
    res.json(store.exportAllData());
  });

  app.delete('/api/events', (req, res) => {
    const opAuth = requireOperatorAuth(req);
    if (!opAuth.ok) {
      return res.status(opAuth.status).json({ ok: false, error: opAuth.error });
    }
    store.clearTelemetryEvents();
    return res.json({ ok: true });
  });

  app.get('/api/memories', (_req, res) => {
    return res.json({ ok: true, memories: store.listMemories() });
  });

  app.post('/api/memories', (req, res) => {
    const parsed = MemoryCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: parsed.error.message });
    }
    const now = Date.now();
    const item = {
      id: `mem-${now}`,
      label: parsed.data.label,
      note: parsed.data.note,
      room: parsed.data.room,
      heading: parsed.data.heading ?? null,
      source: parsed.data.source,
      timestamp: now,
      at: new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    store.addMemory(item);
    return res.status(201).json({ ok: true, memory: item });
  });

  app.delete('/api/memories/:id', (req, res) => {
    const deleted = store.deleteMemory(req.params.id);
    return res.json({ ok: true, deleted });
  });

  app.delete('/api/memories', (_req, res) => {
    store.clearMemories();
    return res.json({ ok: true });
  });

  // -------------------------------------------------------------
  // GEMINI MULTIMODAL ANALYSIS PIPELINE
  // -------------------------------------------------------------
  app.post('/api/sentra/analyze', async (req, res) => {
    const parsed = AnalyzeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        status: 'error',
        errorCode: 'INVALID_RESPONSE',
        errorMessage: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }

    const d = parsed.data;
    const rawWearableDevice = gateway.getLiveState(d.wearableDeviceId);
    const explicitSimulatorSelected = Boolean(d.wearableDeviceId && d.wearableDeviceId.startsWith('SIM-'));
    const wearableDevice =
      rawWearableDevice && (rawWearableDevice.sourceMode !== 'simulator' || explicitSimulatorSelected)
        ? rawWearableDevice
        : null;
    // Never substitute simulator frames into live wearable visual analysis
    const frameEntry =
      wearableDevice && wearableDevice.sourceMode !== 'simulator'
        ? gateway.getLatestFrame(wearableDevice.deviceId, { excludeSimulator: true })
        : null;

    const result = await runSentraAnalysis({
      mode: d.mode,
      explicitOperation: d.operation,
      query: d.query,
      imageDataUrl: d.image ?? null,
      imageTimestamp: d.imageTimestamp ?? null,
      imageDimensions: d.imageDimensions ?? null,
      sensors: d.sensors,
      goal: d.goal ?? null,
      memory: d.memory,
      history: d.history,
      heading: d.heading ?? null,
      wearableDevice,
      wearableFrameBuffer:
        frameEntry && frameEntry.available && frameEntry.cameraConnected && frameEntry.frame
          ? {
              buffer: frameEntry.frame.buffer,
              receivedAt: frameEntry.frame.receivedAt,
              stale: frameEntry.stale,
            }
          : null,
      useWearableFrame: d.useWearableFrame,
      store,
    });

    if (wearableDevice?.connected && result.ok && result.spokenResponse) {
      gateway.enqueueAction(wearableDevice.deviceId, {
        type: 'speech',
        text: result.spokenResponse,
        priority: 'normal',
      });
    }

    return res.json(result);
  });

  return { app, store, gateway, audioReplyStore };
}

async function startServer() {
  const { app, gateway, store } = createSentraApp();
  gateway.startHeartbeatMonitor();

  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      plugins: [
        {
          name: 'sentra-disable-hmr-websocket',
          transform(code, id) {
            if (id.includes('vite/dist/client/client.mjs')) {
              return code
                .replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* HMR disabled in server middleware mode; skip WebSocket connection */'
                )
                .replace(
                  'else throw new SendBeforeConnectError("send was called before connect");',
                  'else return;'
                )
                .replace(
                  'else throw new SendBeforeConnectError("invoke was called before connect");',
                  'else return;'
                );
            }
          },
        },
      ],
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const httpServer = http.createServer(app);
  attachLiveVoiceWebSocket({ server: httpServer, gateway, store });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`SENTRA server listening on http://0.0.0.0:${PORT}`);
  });
}

// Start server only when executed directly as entry point
const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  startServer().catch((err) => {
    console.error('Failed to start SENTRA server:', err);
    process.exit(1);
  });
}
