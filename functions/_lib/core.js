export const SESSION_COOKIE = "gp_session";
export const PASSWORD_ITERATIONS = 100000;
export const FREE_PERSON_LIMIT = 10;
export const FREE_STORAGE_LIMIT_BYTES = 20 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 900000;

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      ...headers,
    },
  });
}

export function clean(value) {
  return String(value ?? "").trim();
}

export function cleanArray(value) {
  return Array.isArray(value) ? value.map(clean).filter(Boolean) : [];
}

export function publicError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  error.expose = true;
  return error;
}

export function randomId(prefix) {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `${prefix}_${base64Url(bytes).slice(0, 16)}`;
}

export function normalizePhone(value) {
  let phone = clean(value).replace(/[^0-9+]/g, "");
  if (phone.startsWith("+84")) phone = `0${phone.slice(3)}`;
  else if (phone.startsWith("84") && phone.length >= 11) phone = `0${phone.slice(2)}`;
  return phone.replace(/\D/g, "").slice(0, 11);
}

export function validVietnamPhone(phone) {
  return /^0\d{9,10}$/.test(normalizePhone(phone));
}

export function slugify(value) {
  return clean(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42) || "gia-pha";
}

export function base64Url(bytes) {
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function bytesFromBase64(value) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

export async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64Url(new Uint8Array(digest));
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return base64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))));
}

function parseCookies(request) {
  return Object.fromEntries((request.headers.get("Cookie") || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf("=");
      return index < 0 ? [part, ""] : [part.slice(0, index), part.slice(index + 1)];
    }));
}

export async function signSession(env, payload) {
  if (!clean(env.AUTH_SECRET) || env.AUTH_SECRET === "change-this-secret") {
    throw new Error("AUTH_SECRET chưa được cấu hình.");
  }
  const body = base64Url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${body}.${await hmac(env.AUTH_SECRET, body)}`;
}

export async function readSession(request, env) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token || !token.includes(".") || !clean(env.AUTH_SECRET)) return null;
  const [body, signature] = token.split(".");
  if (await hmac(env.AUTH_SECRET, body) !== signature) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body)));
    if (payload.scope !== "account" || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (error) {
    return null;
  }
}

export function sessionCookie(token, maxAge = 2592000) {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; SameSite=Lax; HttpOnly; Secure`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`;
}

export async function passwordHash(password, saltBytes, iterations = PASSWORD_ITERATIONS) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return base64Url(new Uint8Array(bits));
}

export async function bodyJson(request) {
  try {
    return await request.json();
  } catch (error) {
    return {};
  }
}

export function mutationOriginAllowed(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch (error) {
    return false;
  }
}

export async function accountFromSession(request, env) {
  const session = await readSession(request, env);
  if (!session?.accountId || session.platform) return null;
  const account = await env.DB.prepare(
    "SELECT id, phone, phone_display, display_name, status, created_at FROM accounts WHERE id = ?",
  ).bind(session.accountId).first();
  return account?.status === "active" ? account : null;
}

export async function platformFromSession(request, env) {
  const session = await readSession(request, env);
  if (!session?.platform) return false;
  if (!session.accountId) return true;
  const account = await env.DB.prepare(
    "SELECT id FROM platform_admin_accounts WHERE id = ? AND status = 'active'",
  ).bind(session.accountId).first();
  return !!account;
}

export function familySlugFromRequest(request) {
  const url = new URL(request.url);
  return clean(request.headers.get("X-Family-Slug") || url.searchParams.get("family")).toLowerCase();
}

export async function membershipFromRequest(request, env, account = null) {
  const currentAccount = account || await accountFromSession(request, env);
  if (!currentAccount) return null;
  const slug = familySlugFromRequest(request);
  if (!slug) return null;
  const row = await env.DB.prepare(
    `SELECT f.id AS family_id, f.slug, f.name AS family_name, f.plan, f.person_limit,
      f.storage_limit_bytes, f.status AS family_status, f.owner_account_id,
      m.role, COALESCE(m.person_id, '') AS person_id, m.status AS membership_status
     FROM family_memberships m
     JOIN families f ON f.id = m.family_id
     WHERE m.account_id = ? AND f.slug = ?`,
  ).bind(currentAccount.id, slug).first();
  if (!row || row.membership_status !== "active" || row.family_status !== "active") return null;
  return { ...row, account: currentAccount };
}

export function frontendRole(membership) {
  if (!membership) return "viewer";
  return membership.role === "owner" ? "admin" : membership.role;
}

export function publicMembershipUser(membership) {
  if (!membership) return null;
  return {
    username: membership.account.phone_display,
    displayName: membership.account.display_name,
    role: frontendRole(membership),
    personId: clean(membership.person_id),
    isRoot: membership.role === "owner",
    familySlug: membership.slug,
    familyName: membership.family_name,
    plan: membership.plan,
    personLimit: Number(membership.person_limit || FREE_PERSON_LIMIT),
  };
}

export function canEditAll(membership) {
  return !!membership && ["owner", "admin", "clan_head"].includes(membership.role);
}

export function canManageMembers(membership) {
  return !!membership && ["owner", "admin"].includes(membership.role);
}

export async function listAccountFamilies(env, accountId) {
  const result = await env.DB.prepare(
    `SELECT f.id, f.slug, f.name, f.plan, f.person_limit, f.storage_limit_bytes,
      f.status, m.role, COALESCE(m.person_id, '') AS person_id
     FROM family_memberships m
     JOIN families f ON f.id = m.family_id
     WHERE m.account_id = ? AND m.status = 'active'
     ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, f.created_at`,
  ).bind(accountId).all();
  return (result.results || []).map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    plan: row.plan,
    personLimit: Number(row.person_limit || FREE_PERSON_LIMIT),
    storageLimitBytes: Number(row.storage_limit_bytes || 0),
    status: row.status,
    role: row.role,
    personId: clean(row.person_id),
  }));
}

export async function verifyTurnstile(request, env, token) {
  if (!clean(env.TURNSTILE_SECRET_KEY)) return true;
  if (!clean(token)) return false;
  const form = new FormData();
  form.set("secret", env.TURNSTILE_SECRET_KEY);
  form.set("response", clean(token));
  form.set("remoteip", request.headers.get("CF-Connecting-IP") || "");
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: form,
  });
  const result = await response.json().catch(() => ({}));
  return result.success === true;
}
