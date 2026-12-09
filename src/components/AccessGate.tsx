import React, { useEffect, useState } from 'react';
import { checkAppAccess, unlockApp } from '../services/access';

export function AccessGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<'checking' | 'locked' | 'ready'>('checking');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    checkAppAccess().then(authenticated => setState(authenticated ? 'ready' : 'locked'))
      .catch(() => { setError('Cannot reach SENTRA. Check your connection and reload.'); setState('locked'); });
  }, []);
  if (state === 'ready') return <>{children}</>;
  return <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#0b1020', color: 'white', padding: 24 }}>
    <form style={{ width: 'min(100%, 360px)', display: 'grid', gap: 16 }} onSubmit={async e => {
      e.preventDefault(); setBusy(true); setError('');
      try {
        await unlockApp(token);
        setToken(''); setState('ready');
      } catch (err) { setError(err instanceof Error ? err.message : 'Unable to sign in.'); }
      finally { setBusy(false); }
    }}>
      <h1 style={{ fontSize: 28, fontWeight: 700 }}>SENTRA</h1>
      {state === 'checking' ? <p>Checking access…</p> : <>
        <p>Enter your SENTRA access code to open your camera and assistant.</p>
        <label htmlFor="sentra-access-code">Access code</label>
        <input id="sentra-access-code" type="password" autoComplete="current-password" value={token} onChange={e => setToken(e.target.value)} required style={{ color: '#111', backgroundColor: '#fff', border: '1px solid #9ca3af', padding: 12, borderRadius: 8 }} />
        {error && <p role="alert">{error}</p>}
        <button disabled={busy} type="submit" style={{ padding: 12, background: '#2563eb', borderRadius: 8 }}>{busy ? 'Checking…' : 'Unlock SENTRA'}</button>
      </>}
    </form>
  </main>;
}
