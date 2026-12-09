import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAppAccess, unlockApp } from '../src/services/access';

afterEach(() => vi.unstubAllGlobals());

describe('app access responses', () => {
  it('accepts a normal authenticated response', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))
      .mockResolvedValueOnce(new Response('{"authenticated":true}', { status: 200 })));
    await expect(unlockApp('example')).resolves.toBeUndefined();
  });

  it('checks the session before accepting an empty successful response', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response('{"authenticated":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(unlockApp('example')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not unlock if an empty response did not establish a session', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response('{"authenticated":false}', { status: 200 })));
    await expect(unlockApp('example')).rejects.toThrow('could not confirm');
  });

  it('shows a useful error when a rejection has an empty body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    await expect(unlockApp('example')).rejects.toThrow('Incorrect access code');
  });

  it('rejects an empty access-check response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
    await expect(checkAppAccess()).rejects.toThrow('Cannot check access');
  });
});
