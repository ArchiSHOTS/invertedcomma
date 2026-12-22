/**
 * password.ts — password hashing that works on Node and on Cloudflare Workers.
 *
 * New hashes use PBKDF2-SHA256 through Web Crypto (built into both runtimes,
 * no native module). Old bcrypt hashes ("$2a$/$2b$…") still verify through
 * bcryptjs, and callers re-hash them to PBKDF2 after a successful login.
 *
 * Format: pbkdf2_sha256$<iterations>$<salt b64>$<hash b64>
 *
 * Iterations are kept modest because the Workers free plan allows ~10 ms of
 * CPU per request. Login and register are rate-limited (authLimiter), and the
 * iteration count is stored in each hash, so it can be raised later without
 * breaking existing accounts.
 */
import bcryptjs from "bcryptjs";

const PREFIX = "pbkdf2_sha256";
const ITERATIONS = Number(process.env.PBKDF2_ITERATIONS ?? 20_000);
const KEY_BITS = 256;

const enc = new TextEncoder();
const b64 = (buf: ArrayBuffer | Uint8Array) => Buffer.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, KEY_BITS);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, ITERATIONS);
  return `${PREFIX}$${ITERATIONS}$${b64(salt)}$${b64(hash)}`;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) return false;
  if (stored.startsWith(`${PREFIX}$`)) {
    const [, iter, salt, hash] = stored.split("$");
    const got = new Uint8Array(await derive(password, unb64(salt), Number(iter)));
    return timingSafeEqual(got, unb64(hash));
  }
  if (/^\$2[aby]\$/.test(stored)) return bcryptjs.compare(password, stored);
  return false;
}

/** True when a stored hash should be replaced with a fresh PBKDF2 one. */
export function needsRehash(stored: string | null | undefined): boolean {
  if (!stored) return false;
  if (!stored.startsWith(`${PREFIX}$`)) return true;
  return Number(stored.split("$")[1]) < ITERATIONS;
}
