// Shared helpers: environment, JSON responses, errors, crypto, auth.

export interface Env {
  DB: D1Database;
  SESSION_TTL: string;
  ARENA_ENERGY_MAX: string;
  ARENA_ENERGY_REGEN_MINUTES: string;
  // Player reports become GitHub issues: a fine-grained token with Issues read/write on the repository (a Worker
  // secret, set by the deploy workflow from the repository secret GH_REPORTS_TOKEN) and "owner/repo".
  GITHUB_REPORTS_TOKEN?: string;
  GITHUB_REPORTS_REPO?: string;
}

export interface User {
  id: string;
  username: string;
  avatar_id: string;
  coins: number;
  coupons: number;
  rating: number;
  wins: number;
  losses: number;
  arena_energy: number;
  energy_updated: number;
  created_at: number;
  last_seen: number;
}

export interface Ctx {
  req: Request;
  env: Env;
  url: URL;
  params: Record<string, string>;
  user: User | null;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message ?? code);
  }
}

export const now = () => Math.floor(Date.now() / 1000);

// Numeric settings from [vars]; the defaults apply when a variable isn't set (e.g. a dashboard-only deploy).
const DEFAULTS = { SESSION_TTL: 2592000, ARENA_ENERGY_MAX: 5, ARENA_ENERGY_REGEN_MINUTES: 30 } as const;
export function setting(env: Env, key: keyof typeof DEFAULTS): number {
  const v = parseInt(String((env as any)[key] ?? ""), 10);
  return Number.isFinite(v) && v > 0 ? v : DEFAULTS[key];
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
    },
  });
}

export function ok(data: Record<string, unknown> = {}): Response {
  return json({ ok: true, ...data });
}

export async function body<T = Record<string, unknown>>(ctx: Ctx): Promise<T> {
  if (ctx.req.method === "GET") return {} as T;
  try {
    return (await ctx.req.json()) as T;
  } catch {
    throw new ApiError(400, "bad_json", "Request body must be JSON.");
  }
}

export function requireUser(ctx: Ctx): User {
  if (!ctx.user) throw new ApiError(401, "unauthorized", "Log in first.");
  return ctx.user;
}

export function str(v: unknown, name: string, min = 1, max = 64): string {
  if (typeof v !== "string" || v.length < min || v.length > max)
    throw new ApiError(400, "bad_field", `${name} must be a string of ${min}-${max} characters.`);
  return v;
}

export function int(v: unknown, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
    throw new ApiError(400, "bad_field", `${name} must be an integer between ${min} and ${max}.`);
  return v;
}

// ---- crypto ----

const hex = (b: ArrayBuffer | Uint8Array) =>
  [...(b instanceof Uint8Array ? b : new Uint8Array(b))].map((x) => x.toString(16).padStart(2, "0")).join("");

export function randomId(bytes = 12): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

const PBKDF2_ITERATIONS = 100_000;

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as unknown as BufferSource, iterations }, key, 256);
  return hex(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `${PBKDF2_ITERATIONS}$${hex(salt)}$${await pbkdf2(password, salt, PBKDF2_ITERATIONS)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [it, saltHex, hashHex] = stored.split("$");
  const salt = new Uint8Array((saltHex.match(/../g) ?? []).map((h) => parseInt(h, 16)));
  const candidate = await pbkdf2(password, salt, parseInt(it, 10));
  // constant-time compare
  if (candidate.length !== hashHex.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ hashHex.charCodeAt(i);
  return diff === 0;
}

// ---- auth ----

export async function createSession(env: Env, userId: string, platform: string): Promise<string> {
  const token = randomId(32);
  const t = now();
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, platform, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(await sha256(token), userId, platform, t, t + setting(env, "SESSION_TTL"))
    .run();
  return token;
}

export async function userFromRequest(req: Request, env: Env): Promise<User | null> {
  const auth = req.headers.get("authorization") ?? "";
  const m = auth.match(/^Bearer\s+([0-9a-f]{64})$/i);
  if (!m) return null;
  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  )
    .bind(await sha256(m[1]), now())
    .first<User & { password_hash?: string }>();
  if (!row) return null;
  delete row.password_hash;
  return row;
}

export function publicUser(u: User) {
  return {
    id: u.id,
    username: u.username,
    avatarId: u.avatar_id,
    coins: u.coins,
    coupons: u.coupons,
    rating: u.rating,
    wins: u.wins,
    losses: u.losses,
  };
}
