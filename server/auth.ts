import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

export function generateRoomToken(): string {
  // 18 random bytes = 144 bits entropy (exceeds >= 16 bytes requirement in RULE-07)
  return crypto.randomBytes(18).toString('base64url');
}

export function generateEntityId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function hashPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pin, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPinHash(pin: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const actual = crypto.scryptSync(pin, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export interface RoomSessionPayload {
  roomId: string;
  pinVersion: number;
}

export async function signRoomSession(
  secret: string,
  payload: RoomSessionPayload,
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ roomId: payload.roomId, pinVersion: payload.pinVersion })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(key);
}

export async function verifyRoomSession(
  secret: string,
  jwt: string,
): Promise<RoomSessionPayload | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(jwt, key, { algorithms: ['HS256'] });
    if (
      typeof payload.roomId === 'string' &&
      typeof payload.pinVersion === 'number'
    ) {
      return { roomId: payload.roomId, pinVersion: payload.pinVersion };
    }
    return null;
  } catch {
    return null;
  }
}

export const ROOM_COOKIE_NAME = 'tl_room_session';
export const ADMIN_COOKIE_NAME = 'tl_admin_session';

export interface AdminSessionPayload {
  role: 'admin';
  version: number;
}

export async function signAdminSession(secret: string, version: number): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ role: 'admin', version })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(key);
}

export async function verifyAdminSession(
  secret: string,
  jwt: string,
): Promise<AdminSessionPayload | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(jwt, key, { algorithms: ['HS256'] });
    if (payload.role === 'admin' && typeof payload.version === 'number') {
      return { role: 'admin', version: payload.version };
    }
    return null;
  } catch {
    return null;
  }
}

export function verifyPlainSecret(input: string, expected: string): boolean {
  const a = Buffer.from(input, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

interface RateLimitEntry {
  failures: number;
  lockedUntilMs: number;
}

export class PinRateLimiter {
  private readonly store = new Map<string, RateLimitEntry>();
  private readonly maxFailures: number;
  private readonly lockDurationMs: number;

  constructor(maxFailures = 5, lockDurationMs = 60_000) {
    this.maxFailures = maxFailures;
    this.lockDurationMs = lockDurationMs;
  }

  private key(roomId: string, ip: string): string {
    return `${roomId}::${ip}`;
  }

  checkLock(roomId: string, ip: string, nowMs = Date.now()): { locked: boolean; retryAfterSeconds: number } {
    const entry = this.store.get(this.key(roomId, ip));
    if (!entry) return { locked: false, retryAfterSeconds: 0 };
    if (entry.lockedUntilMs > nowMs) {
      return {
        locked: true,
        retryAfterSeconds: Math.ceil((entry.lockedUntilMs - nowMs) / 1000),
      };
    }
    if (entry.lockedUntilMs > 0 && entry.lockedUntilMs <= nowMs) {
      this.store.delete(this.key(roomId, ip));
    }
    return { locked: false, retryAfterSeconds: 0 };
  }

  recordFailure(roomId: string, ip: string, nowMs = Date.now()): { locked: boolean; retryAfterSeconds: number; remaining: number } {
    const k = this.key(roomId, ip);
    const cur = this.store.get(k) ?? { failures: 0, lockedUntilMs: 0 };
    cur.failures += 1;
    if (cur.failures >= this.maxFailures) {
      cur.lockedUntilMs = nowMs + this.lockDurationMs;
      this.store.set(k, cur);
      return {
        locked: true,
        retryAfterSeconds: Math.ceil(this.lockDurationMs / 1000),
        remaining: 0,
      };
    }
    this.store.set(k, cur);
    return {
      locked: false,
      retryAfterSeconds: 0,
      remaining: this.maxFailures - cur.failures,
    };
  }

  reset(roomId: string, ip: string): void {
    this.store.delete(this.key(roomId, ip));
  }
}
