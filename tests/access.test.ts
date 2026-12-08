import http from 'node:http';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createSentraApp } from '../server';
import { attachLiveVoiceWebSocket } from '../server/liveVoiceGateway';

describe('private hosted access', () => {
  let server: http.Server;
  let base: string;
  let cookie: string;
  let closeStore: () => void;
  const oldAccess = process.env.SENTRA_REQUIRE_ACCESS;
  const oldToken = process.env.SENTRA_OPERATOR_TOKEN;
  const oldKey = process.env.GEMINI_API_KEY;
  beforeAll(async () => {
    process.env.SENTRA_REQUIRE_ACCESS = 'true';
    process.env.SENTRA_OPERATOR_TOKEN = 'test-private-access-code';
    delete process.env.GEMINI_API_KEY;
    const app = createSentraApp({ dbPath: ':memory:' });
    closeStore = () => app.store.close();
    server = http.createServer(app.app);
    attachLiveVoiceWebSocket({ server, gateway: app.gateway, store: app.store });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    closeStore();
    if (oldAccess === undefined) delete process.env.SENTRA_REQUIRE_ACCESS; else process.env.SENTRA_REQUIRE_ACCESS = oldAccess;
    if (oldToken === undefined) delete process.env.SENTRA_OPERATOR_TOKEN; else process.env.SENTRA_OPERATOR_TOKEN = oldToken;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey;
  });
  it('blocks private API and WebSocket access, while keeping health public', async () => {
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    for (const path of ['/api/device/frame/latest', '/api/device/frame/stream', '/api/device/status', '/api/memories']) {
      expect((await fetch(`${base}${path}`)).status).toBe(401);
    }
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/live/voice`);
    const [, response] = await once(ws, 'unexpected-response');
    expect(response.statusCode).toBe(401);
    ws.on('error', () => {});
    ws.terminate();
  });
  it('authenticates a session and accepts its WebSocket without leaking the access code', async () => {
    const bad = await fetch(`${base}/api/access`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }) });
    expect(bad.status).toBe(401);
    const login = await fetch(`${base}/api/access`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'test-private-access-code' }) });
    expect(login.status).toBe(200);
    cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect(cookie).not.toContain('test-private-access-code');
    expect((await fetch(`${base}/api/memories`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/memories`, { headers: { cookie: `${cookie}tampered` } })).status).toBe(401);
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/live/voice`, { headers: { cookie } });
    await once(ws, 'open');
    await once(ws, 'close'); // Missing Gemini key closes after the authenticated upgrade.
  });
  it('rejects cross-origin requests and unauthenticated hardware writes', async () => {
    expect((await fetch(`${base}/api/memories`, { headers: { cookie, origin: 'https://other.example' } })).status).toBe(401);
    expect((await fetch(`${base}/api/device/telemetry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
  });
});
