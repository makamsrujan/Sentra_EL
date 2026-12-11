import { afterEach, describe, expect, it, vi } from 'vitest';
import { runGeminiDiagnostic } from '../src/services/deviceApi';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
describe('Gemini diagnostic client', () => {
  it('reports an expired operator session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })));
    await expect(runGeminiDiagnostic()).rejects.toThrow('session has expired');
  });
  it('rejects an invalid diagnostic response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
    await expect(runGeminiDiagnostic()).rejects.toThrow('invalid Gemini diagnostic');
  });
  it('returns the service diagnostic result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, apiReachable: false, errorCode: 'QUOTA_EXHAUSTED' }), { status: 200 })));
    await expect(runGeminiDiagnostic()).resolves.toMatchObject({ errorCode: 'QUOTA_EXHAUSTED' });
  });
  it('reports a stalled request', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url, opts) => new Promise((_resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))))));
    const result = expect(runGeminiDiagnostic()).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(45000);
    await result;
  });
});
