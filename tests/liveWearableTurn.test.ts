import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ inputs: [] as Record<string, unknown>[], config: null as any, closed: false }));
vi.mock('../server/liveVoiceGateway', () => ({ resolveLiveModelName: () => 'test-live' }));
vi.mock('@google/genai', () => ({
  Modality: { AUDIO: 'AUDIO' },
  GoogleGenAI: class {
    live = {
      connect: async (options: any) => {
        mock.config = options.config;
        return {
          sendRealtimeInput: (input: Record<string, unknown>) => {
            mock.inputs.push(input);
            if ('activityEnd' in input) queueMicrotask(() => options.callbacks.onmessage({
              serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.from([1, 2, 3, 4]).toString('base64') } }] }, turnComplete: true },
            }));
          },
          close: () => { mock.closed = true; },
        };
      },
    };
  },
}));

import { runGeminiLiveWearableTurn } from '../server/audio/liveWearableTurn';
import { createWavHeader } from '../server/validation';

describe('recorded wearable voice turn', () => {
  beforeEach(() => { mock.inputs = []; mock.config = null; mock.closed = false; });
  it('marks one recorded audio activity and returns a WAV reply', async () => {
    const pcm = Buffer.alloc(9000, 1);
    const result = await runGeminiLiveWearableTurn({
      wavBuffer: Buffer.concat([createWavHeader(pcm.length, 16000, 1, 16), pcm]),
      jpegFrameBuffer: null, sensorsSummary: 'Forward obstacle: 30 cm', memoriesSummary: '', apiKey: 'test',
    });
    expect(mock.config.realtimeInputConfig.automaticActivityDetection.disabled).toBe(true);
    expect(mock.inputs.map((v) => Object.keys(v)[0])).toEqual(['activityStart', 'audio', 'audio', 'activityEnd']);
    expect(mock.config.systemInstruction).toContain('Forward obstacle: 30 cm');
    expect(result.ok).toBe(true);
    expect(result.wavBuffer?.subarray(0, 4).toString()).toBe('RIFF');
    expect(mock.closed).toBe(true);
  });
});
