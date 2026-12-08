import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const cookieName = 'sentra_access';
const lifetimeMs = 12 * 60 * 60 * 1000;

export function accessRequired(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.SENTRA_REQUIRE_ACCESS === 'true';
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function validOperatorToken(provided: string): boolean {
  const token = process.env.SENTRA_OPERATOR_TOKEN?.trim();
  return Boolean(token && provided && equal(token, provided));
}

function sign(value: string): string {
  return crypto.createHmac('sha256', process.env.SENTRA_OPERATOR_TOKEN!.trim()).update(value).digest('hex');
}

export function createAccessCookie(): string {
  const value = `${Date.now() + lifetimeMs}.${crypto.randomBytes(16).toString('hex')}`;
  return `${cookieName}=${value}.${sign(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${lifetimeMs / 1000}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;
}

export function hasAccess(req: IncomingMessage): boolean {
  if (!accessRequired()) return true;
  if (!process.env.SENTRA_OPERATOR_TOKEN?.trim()) return false;
  const raw = req.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  if (!raw) return false;
  const parts = raw.split('.');
  if (parts.length !== 3 || !/^\d+$/.test(parts[0]) || !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{64}$/.test(parts[2])) return false;
  const expires = Number(parts[0]);
  if (!Number.isSafeInteger(expires) || expires <= Date.now() || expires > Date.now() + lifetimeMs) return false;
  return equal(parts[2], sign(`${parts[0]}.${parts[1]}`));
}

export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return url.host === req.headers.host && (url.protocol === 'https:' || (process.env.NODE_ENV !== 'production' && url.protocol === 'http:'));
  } catch { return false; }
}
