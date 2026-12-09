type AccessResponse = { authenticated?: boolean; ok?: boolean; error?: string };

async function readJson(response: Response): Promise<AccessResponse | null> {
  try {
    const value: unknown = await response.json();
    return value && typeof value === 'object' && !Array.isArray(value) ? value as AccessResponse : null;
  } catch {
    return null;
  }
}

export async function checkAppAccess(): Promise<boolean> {
  const response = await fetch('/api/access', { cache: 'no-store' });
  const data = await readJson(response);
  if (!response.ok || typeof data?.authenticated !== 'boolean') {
    throw new Error('Cannot check access right now. Check your connection and try again.');
  }
  return data.authenticated;
}

export async function unlockApp(token: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch('/api/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      cache: 'no-store',
    });
  } catch {
    throw new Error('Cannot reach SENTRA. Check your connection and try again.');
  }
  const data = await readJson(response);
  if (!response.ok) {
    if (response.status === 429) throw new Error('Too many attempts. Please wait 15 minutes and try again.');
    if (response.status === 401) throw new Error('Incorrect access code. Check it and try again.');
    throw new Error(data?.error || 'SENTRA is temporarily unavailable. Please try again.');
  }
  // Only unlock after the browser and server confirm that the session works,
  // including when an intermediary returned an empty successful response.
  try {
    if (await checkAppAccess()) return;
  } catch { /* report a retryable error below */ }
  throw new Error('SENTRA could not confirm your sign-in. Check your connection and try again.');
}
