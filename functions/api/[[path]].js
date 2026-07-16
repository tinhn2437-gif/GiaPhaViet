import {
  FREE_PERSON_LIMIT,
  FREE_STORAGE_LIMIT_BYTES,
  MAX_PHOTO_BYTES,
  PASSWORD_ITERATIONS,
  accountFromSession,
  base64Url,
  bodyJson,
  bytesFromBase64,
  canEditAll,
  canManageMembers,
  clean,
  cleanArray,
  clearSessionCookie,
  familySlugFromRequest,
  fromBase64Url,
  frontendRole,
  json,
  listAccountFamilies,
  membershipFromRequest,
  mutationOriginAllowed,
  normalizePhone,
  passwordHash,
  platformFromSession,
  publicError,
  publicMembershipUser,
  randomId,
  readSession,
  sessionCookie,
  sha256,
  signSession,
  slugify,
  validVietnamPhone,
  verifyTurnstile,
} from "../_lib/core.js";
import {
  familyDiagnostics,
  memberChanges,
  memberEditableIds,
  normalizeFamilyPayload,
  normalizePerson,
  normalizeRelationships,
  referencedPhotoIds,
} from "../_lib/family.js";

const MAX_FAMILIES_PER_OWNER = 1;
const MAX_IMPORT_PEOPLE = 5000;
const PHOTO_SHARD_COUNT = 8;
const PHOTO_SHARD_SOFT_LIMIT_BYTES = 475 * 1024 * 1024;
const DEFAULT_GLOBAL_STORAGE_LIMIT_BYTES = PHOTO_SHARD_COUNT * PHOTO_SHARD_SOFT_LIMIT_BYTES;

function nowIso() {
  return new Date().toISOString();
}

function familyPublicMeta(membership, peopleCount = null) {
  return {
    id: membership.family_id,
    slug: membership.slug,
    name: membership.family_name,
    plan: membership.plan,
    personLimit: Number(membership.person_limit || FREE_PERSON_LIMIT),
    storageLimitBytes: Number(membership.storage_limit_bytes || 0),
    role: membership.role,
    personId: clean(membership.person_id),
    peopleCount,
  };
}

async function readFamily(env, membership) {
  const rows = await env.DB.prepare(
    "SELECT person_id, json FROM family_people WHERE family_id = ? ORDER BY created_at, person_id",
  ).bind(membership.family_id).all();
  const people = [];
  for (const row of rows.results || []) {
    try {
      const person = normalizePerson(JSON.parse(row.json || "{}"), row.person_id);
      if (person.fullName) people.push(person);
    } catch (error) {
      console.error("Invalid person row", membership.family_id, row.person_id, error?.message || error);
    }
  }
  const data = { familyName: membership.family_name, people };
  normalizeRelationships(data);
  return data;
}

async function savePeople(env, familyId, people) {
  if (!people.length) return;
  const now = nowIso();
  const unique = [...new Map(people.map((person) => [person.id, person])).values()];
  for (let offset = 0; offset < unique.length; offset += 80) {
    const statements = unique.slice(offset, offset + 80).map((person) => env.DB.prepare(
      `INSERT INTO family_people (family_id, person_id, json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(family_id, person_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
    ).bind(familyId, person.id, JSON.stringify(person), now, now));
    await env.DB.batch(statements);
  }
}

async function replaceFamily(env, membership, payload) {
  const data = normalizeFamilyPayload(payload, membership.family_name);
  if (data.people.length > MAX_IMPORT_PEOPLE) throw publicError(`Mỗi lần chỉ nhập tối đa ${MAX_IMPORT_PEOPLE} người.`, 400);
  if (data.people.length > Number(membership.person_limit)) throw planLimitError(env, membership);
  await env.DB.prepare("DELETE FROM family_people WHERE family_id = ?").bind(membership.family_id).run();
  await savePeople(env, membership.family_id, data.people);
  await env.DB.prepare("UPDATE families SET name = ?, updated_at = ? WHERE id = ?")
    .bind(data.familyName, nowIso(), membership.family_id).run();
  membership.family_name = data.familyName;
  await reconcileMembershipIdentities(env, membership.family_id, data);
  await pruneUnusedPhotos(env, membership, data);
  return data;
}

async function reconcileMembershipIdentities(env, familyId, data) {
  const validIds = new Set(data.people.map((person) => person.id));
  const rows = await env.DB.prepare(
    "SELECT account_id, person_id FROM family_memberships WHERE family_id = ? AND person_id IS NOT NULL",
  ).bind(familyId).all();
  const invalid = (rows.results || []).filter((row) => row.person_id && !validIds.has(row.person_id));
  if (invalid.length) {
    await env.DB.batch(invalid.map((row) => env.DB.prepare(
      "UPDATE family_memberships SET person_id = NULL, updated_at = ? WHERE family_id = ? AND account_id = ?",
    ).bind(nowIso(), familyId, row.account_id)));
  }
}

function parsePhotoDataUrl(dataUrl) {
  const value = clean(dataUrl);
  const match = value.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([a-zA-Z0-9+/=]+)$/i);
  if (!match) throw publicError("Ảnh không hợp lệ. Chỉ hỗ trợ JPEG, PNG, WebP hoặc GIF.", 400);
  const bytes = bytesFromBase64(match[2]);
  if (bytes.byteLength > MAX_PHOTO_BYTES) throw publicError("Ảnh quá lớn sau khi nén. Giới hạn mỗi ảnh là 900 KB.", 413);
  return { contentType: match[1].toLowerCase(), bytes };
}

async function familyPhotoBytes(env, familyId) {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM photos WHERE family_id = ?")
    .bind(familyId).first();
  return Number(row?.bytes || 0);
}

async function globalPhotoBytes(env) {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM photos").first();
  return Number(row?.bytes || 0);
}

function photoShard(env, index) {
  const shard = Number(index);
  const database = Number.isInteger(shard) && shard >= 1 && shard <= PHOTO_SHARD_COUNT
    ? env[`PHOTOS_${shard}`]
    : null;
  if (!database) throw publicError("Kho ảnh D1 chưa được cấu hình đầy đủ.", 503);
  return database;
}

function bytesFromStoredBlob(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value === "object") {
    const indexes = Object.keys(value).filter((key) => /^\d+$/.test(key)).sort((left, right) => Number(left) - Number(right));
    if (indexes.length) return Uint8Array.from(indexes.map((key) => Number(value[key])));
  }
  return new Uint8Array();
}

async function selectPhotoShard(env, sizeBytes) {
  const result = await env.DB.prepare(
    "SELECT storage_shard AS shard, COALESCE(SUM(size_bytes), 0) AS bytes FROM photos GROUP BY storage_shard",
  ).all();
  const usage = new Map((result.results || []).map((row) => [Number(row.shard), Number(row.bytes || 0)]));
  const candidates = Array.from({ length: PHOTO_SHARD_COUNT }, (_, offset) => ({
    index: offset + 1,
    usedBytes: usage.get(offset + 1) || 0,
  })).sort((left, right) => left.usedBytes - right.usedBytes || left.index - right.index);
  const target = candidates.find((candidate) => candidate.usedBytes + sizeBytes <= PHOTO_SHARD_SOFT_LIMIT_BYTES);
  if (!target) throw publicError("Dung lượng ảnh miễn phí toàn hệ thống đã hết. Vui lòng liên hệ quản trị.", 503);
  return { index: target.index, database: photoShard(env, target.index) };
}

async function storePhotoDataUrl(env, membership, accountId, dataUrl) {
  const parsed = parsePhotoDataUrl(dataUrl);
  const globalLimit = Math.max(0, Number(env.GLOBAL_STORAGE_LIMIT_BYTES || DEFAULT_GLOBAL_STORAGE_LIMIT_BYTES));
  const globalUsed = await globalPhotoBytes(env);
  if (globalUsed + parsed.bytes.byteLength > globalLimit) {
    throw publicError("Dung l\u01b0\u1ee3ng \u1ea3nh to\u00e0n h\u1ec7 th\u1ed1ng \u0111\u00e3 h\u1ebft. Vui l\u00f2ng li\u00ean h\u1ec7 qu\u1ea3n tr\u1ecb.", 503);
  }
  const used = await familyPhotoBytes(env, membership.family_id);
  if (used + parsed.bytes.byteLength > Number(membership.storage_limit_bytes || 0)) {
    throw publicError(`Gia phả đã hết dung lượng ảnh. ${clean(env.SUPPORT_CONTACT) || "Hãy liên hệ quản trị hệ thống để mở rộng."}`, 403);
  }
  const id = randomId("photo");
  const extension = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" })[parsed.contentType] || "bin";
  const objectKey = `${membership.family_id}/${id}.${extension}`;
  const shard = await selectPhotoShard(env, parsed.bytes.byteLength);
  const binary = parsed.bytes.buffer.slice(parsed.bytes.byteOffset, parsed.bytes.byteOffset + parsed.bytes.byteLength);
  await shard.database.prepare(
    "INSERT INTO photo_objects (object_key, data, content_type, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(objectKey, binary, parsed.contentType, parsed.bytes.byteLength, nowIso()).run();
  try {
    await env.DB.prepare(
      `INSERT INTO photos (id, family_id, object_key, storage_shard, content_type, size_bytes, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, membership.family_id, objectKey, shard.index, parsed.contentType, parsed.bytes.byteLength, accountId, nowIso()).run();
  } catch (error) {
    await shard.database.prepare("DELETE FROM photo_objects WHERE object_key = ?").bind(objectKey).run();
    throw error;
  }
  return `/api/photos/${id}`;
}

async function externalizePersonPhotos(env, membership, accountId, person) {
  if (person.photo.startsWith("data:image/")) person.photo = await storePhotoDataUrl(env, membership, accountId, person.photo);
  const gallery = [];
  for (const value of cleanArray(person.galleryPhotos)) {
    gallery.push(value.startsWith("data:image/") ? await storePhotoDataUrl(env, membership, accountId, value) : value);
  }
  person.galleryPhotos = [...new Set(gallery)];
  if (person.gravePhoto.startsWith("data:image/")) person.gravePhoto = await storePhotoDataUrl(env, membership, accountId, person.gravePhoto);
  return person;
}

async function pruneUnusedPhotos(env, membership, data) {
  const keep = referencedPhotoIds(data);
  const requests = await env.DB.prepare(
    "SELECT payload_json FROM family_change_requests WHERE family_id = ? AND status = 'pending'",
  ).bind(membership.family_id).all();
  for (const row of requests.results || []) {
    try {
      const payload = JSON.parse(row.payload_json || "{}");
      const person = payload.person || payload.changes || {};
      referencedPhotoIds({ people: [person] }).forEach((id) => keep.add(id));
    } catch (error) {
      // Yêu cầu hỏng sẽ được xử lý khi duyệt.
    }
  }
  const rows = await env.DB.prepare(
    "SELECT id, object_key, storage_shard FROM photos WHERE family_id = ?",
  ).bind(membership.family_id).all();
  const unused = (rows.results || []).filter((row) => !keep.has(row.id));
  for (const row of unused) {
    await photoShard(env, row.storage_shard).prepare("DELETE FROM photo_objects WHERE object_key = ?")
      .bind(row.object_key).run();
    await env.DB.prepare("DELETE FROM photos WHERE id = ? AND family_id = ?").bind(row.id, membership.family_id).run();
  }
}

function planLimitError(env, membership) {
  const contact = clean(env.SUPPORT_CONTACT) || "Liên hệ quản trị hệ thống để mở rộng gói.";
  return publicError(`Gói hiện tại chỉ được lưu tối đa ${membership.person_limit} người. ${contact}`, 403);
}

async function ensureCanAddPerson(env, membership, data, extra = 1) {
  if (data.people.length + extra > Number(membership.person_limit || FREE_PERSON_LIMIT)) throw planLimitError(env, membership);
}

async function getAccountByPhone(env, phone) {
  return env.DB.prepare(
    "SELECT id, phone, phone_display, display_name, password_hash, salt, iterations, status FROM accounts WHERE phone = ?",
  ).bind(phone).first();
}

async function uniqueFamilySlug(env, familyName) {
  const base = slugify(familyName);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = randomId("x").split("_")[1].slice(0, 5).toLowerCase();
    const slug = `${base.slice(0, 42)}-${suffix}`;
    if (!await env.DB.prepare("SELECT id FROM families WHERE slug = ?").bind(slug).first()) return slug;
  }
  throw new Error("Không tạo được đường dẫn gia phả duy nhất.");
}

async function createAccountValues(payload) {
  const phone = normalizePhone(payload.phone);
  const password = clean(payload.password);
  const displayName = clean(payload.displayName).slice(0, 100);
  if (!validVietnamPhone(phone)) throw publicError("Số điện thoại Việt Nam không hợp lệ.", 400);
  if (password.length < 8 || password.length > 72) throw publicError("Mật khẩu cần từ 8 đến 72 ký tự.", 400);
  if (displayName.length < 2) throw publicError("Vui lòng nhập họ tên người tạo tài khoản.", 400);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return {
    id: randomId("account"),
    phone,
    phoneDisplay: phone,
    passwordHash: await passwordHash(password, salt),
    salt: base64Url(salt),
    iterations: PASSWORD_ITERATIONS,
    displayName,
  };
}

async function loginResponse(env, accountId, data, status = 200) {
  const token = await signSession(env, {
    scope: "account",
    accountId,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
  });
  return json(data, status, { "Set-Cookie": sessionCookie(token) });
}

async function handleConfig(request, env) {
  return json({
    appName: "Gia Phả Việt",
    freePersonLimit: FREE_PERSON_LIMIT,
    supportContact: clean(env.SUPPORT_CONTACT) || "Liên hệ quản trị hệ thống để mở rộng gói",
    turnstileSiteKey: clean(env.TURNSTILE_SITE_KEY),
    phoneVerification: false,
  });
}

async function inviteByToken(env, rawToken) {
  if (!clean(rawToken)) return null;
  const hash = await sha256(clean(rawToken));
  return env.DB.prepare(
    `SELECT i.*, f.slug, f.name AS family_name, f.status AS family_status
     FROM family_invites i JOIN families f ON f.id = i.family_id
     WHERE i.token_hash = ?`,
  ).bind(hash).first();
}

function inviteUsable(invite) {
  return !!invite && !invite.revoked_at && invite.family_status === "active"
    && new Date(invite.expires_at).getTime() > Date.now()
    && Number(invite.use_count) < Number(invite.max_uses);
}

async function handleInviteInfo(request, env, token) {
  const invite = await inviteByToken(env, token);
  if (!inviteUsable(invite)) return json({ error: "Liên kết mời không còn hiệu lực." }, 404);
  return json({ familySlug: invite.slug, familyName: invite.family_name, role: invite.role, expiresAt: invite.expires_at });
}

async function handleRegister(request, env) {
  const payload = await bodyJson(request);
  if (!await verifyTurnstile(request, env, payload.turnstileToken)) return json({ error: "Vui lòng hoàn thành bước xác nhận chống bot." }, 400);
  const values = await createAccountValues(payload);
  if (await getAccountByPhone(env, values.phone)) return json({ error: "Số điện thoại này đã có tài khoản. Hãy đăng nhập." }, 409);
  const invite = payload.inviteToken ? await inviteByToken(env, payload.inviteToken) : null;
  if (payload.inviteToken && !inviteUsable(invite)) return json({ error: "Liên kết mời không còn hiệu lực." }, 400);
  const now = nowIso();
  const accountStatement = env.DB.prepare(
    `INSERT INTO accounts (id, phone, phone_display, display_name, password_hash, salt, iterations, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  ).bind(values.id, values.phone, values.phoneDisplay, values.displayName, values.passwordHash, values.salt, values.iterations, now, now);

  let family;
  if (invite) {
    await env.DB.batch([
      accountStatement,
      env.DB.prepare(
        `INSERT INTO family_memberships (family_id, account_id, role, person_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      ).bind(invite.family_id, values.id, invite.role, invite.person_id || null, now, now),
      env.DB.prepare("UPDATE family_invites SET use_count = use_count + 1 WHERE id = ? AND use_count < max_uses")
        .bind(invite.id),
    ]);
    family = { slug: invite.slug, name: invite.family_name, role: invite.role };
  } else {
    const familyName = clean(payload.familyName).slice(0, 160);
    if (familyName.length < 3) return json({ error: "Vui lòng nhập tên gia phả." }, 400);
    const familyId = randomId("family");
    const slug = await uniqueFamilySlug(env, familyName);
    await env.DB.batch([
      accountStatement,
      env.DB.prepare(
        `INSERT INTO families (id, slug, name, owner_account_id, plan, person_limit, storage_limit_bytes, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'free', ?, ?, 'active', ?, ?)`,
      ).bind(familyId, slug, familyName, values.id, FREE_PERSON_LIMIT, FREE_STORAGE_LIMIT_BYTES, now, now),
      env.DB.prepare(
        `INSERT INTO family_memberships (family_id, account_id, role, person_id, status, created_at, updated_at)
         VALUES (?, ?, 'owner', NULL, 'active', ?, ?)`,
      ).bind(familyId, values.id, now, now),
    ]);
    family = { slug, name: familyName, role: "owner" };
  }
  return loginResponse(env, values.id, {
    ok: true,
    user: { displayName: values.displayName, phone: values.phoneDisplay },
    family,
  }, 201);
}

async function handleLogin(request, env) {
  const payload = await bodyJson(request);
  const phone = normalizePhone(payload.phone || payload.username);
  const password = clean(payload.password);
  const account = await getAccountByPhone(env, phone);
  if (!account || account.status !== "active") return json({ error: "Sai số điện thoại hoặc mật khẩu." }, 401);
  const expected = await passwordHash(password, fromBase64Url(account.salt), account.iterations || PASSWORD_ITERATIONS);
  if (expected !== account.password_hash) return json({ error: "Sai số điện thoại hoặc mật khẩu." }, 401);
  const families = await listAccountFamilies(env, account.id);
  return loginResponse(env, account.id, {
    ok: true,
    user: { displayName: account.display_name, phone: account.phone_display },
    families,
  });
}

async function handleSession(request, env) {
  const account = await accountFromSession(request, env);
  if (!account) return json({ authenticated: false, user: null, families: [], registrationEnabled: true });
  const families = await listAccountFamilies(env, account.id);
  const membership = await membershipFromRequest(request, env, account);
  return json({
    authenticated: true,
    user: membership ? publicMembershipUser(membership) : {
      username: account.phone_display,
      displayName: account.display_name,
      role: "viewer",
      personId: "",
      isRoot: false,
    },
    account: { id: account.id, phone: account.phone_display, displayName: account.display_name },
    families,
    currentFamily: membership ? familyPublicMeta(membership) : null,
    registrationEnabled: true,
  });
}

async function handleAdminMe(request, env) {
  const membership = await membershipFromRequest(request, env);
  const allowed = membership && ["owner", "admin", "clan_head", "member"].includes(membership.role);
  return json({ authenticated: !!allowed, user: allowed ? publicMembershipUser(membership) : null });
}

async function handleFamiliesCreate(request, env) {
  const account = await accountFromSession(request, env);
  if (!account) return json({ error: "Bạn cần đăng nhập." }, 401);
  const owned = await env.DB.prepare("SELECT COUNT(*) AS count FROM families WHERE owner_account_id = ?")
    .bind(account.id).first();
  if (Number(owned?.count || 0) >= MAX_FAMILIES_PER_OWNER) return json({ error: `Mỗi tài khoản được tạo tối đa ${MAX_FAMILIES_PER_OWNER} gia phả.` }, 403);
  const payload = await bodyJson(request);
  const name = clean(payload.familyName).slice(0, 160);
  if (name.length < 3) return json({ error: "Vui lòng nhập tên gia phả." }, 400);
  const id = randomId("family");
  const slug = await uniqueFamilySlug(env, name);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO families (id, slug, name, owner_account_id, plan, person_limit, storage_limit_bytes, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'free', ?, ?, 'active', ?, ?)`,
    ).bind(id, slug, name, account.id, FREE_PERSON_LIMIT, FREE_STORAGE_LIMIT_BYTES, now, now),
    env.DB.prepare(
      `INSERT INTO family_memberships (family_id, account_id, role, status, created_at, updated_at)
       VALUES (?, ?, 'owner', 'active', ?, ?)`,
    ).bind(id, account.id, now, now),
  ]);
  return json({ id, slug, name, role: "owner", plan: "free", personLimit: FREE_PERSON_LIMIT }, 201);
}

async function handleInviteAccept(request, env) {
  const account = await accountFromSession(request, env);
  if (!account) return json({ error: "Bạn cần đăng nhập trước khi nhận lời mời." }, 401);
  const payload = await bodyJson(request);
  const invite = await inviteByToken(env, payload.inviteToken);
  if (!inviteUsable(invite)) return json({ error: "Liên kết mời không còn hiệu lực." }, 400);
  const existing = await env.DB.prepare("SELECT status FROM family_memberships WHERE family_id = ? AND account_id = ?")
    .bind(invite.family_id, account.id).first();
  if (existing?.status === "active") return json({ familySlug: invite.slug, alreadyJoined: true });
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO family_memberships (family_id, account_id, role, person_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)
       ON CONFLICT(family_id, account_id) DO UPDATE SET role = excluded.role, person_id = excluded.person_id,
       status = 'active', updated_at = excluded.updated_at`,
    ).bind(invite.family_id, account.id, invite.role, invite.person_id || null, now, now),
    env.DB.prepare("UPDATE family_invites SET use_count = use_count + 1 WHERE id = ? AND use_count < max_uses").bind(invite.id),
  ]);
  return json({ familySlug: invite.slug, familyName: invite.family_name, role: invite.role });
}

async function handleMembersList(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!canManageMembers(membership)) return json({ error: "Bạn không có quyền quản lý thành viên gia phả." }, membership ? 403 : 401);
  const members = await env.DB.prepare(
    `SELECT a.id AS account_id, a.phone_display, a.display_name, m.role, COALESCE(m.person_id, '') AS person_id,
      m.created_at, m.status
     FROM family_memberships m JOIN accounts a ON a.id = m.account_id
     WHERE m.family_id = ? AND m.status = 'active'
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at`,
  ).bind(membership.family_id).all();
  const invites = await env.DB.prepare(
    `SELECT id, role, COALESCE(person_id, '') AS person_id, expires_at, max_uses, use_count, created_at
     FROM family_invites WHERE family_id = ? AND revoked_at IS NULL AND expires_at > ? AND use_count < max_uses
     ORDER BY created_at DESC LIMIT 50`,
  ).bind(membership.family_id, nowIso()).all();
  return json({
    currentUser: publicMembershipUser(membership),
    users: (members.results || []).map((item) => ({
      username: item.account_id,
      phone: item.phone_display,
      displayName: item.display_name,
      role: frontendRole({ role: item.role }),
      membershipRole: item.role,
      personId: clean(item.person_id),
      locked: item.role === "owner",
      isRoot: item.role === "owner",
      createdAt: item.created_at,
    })),
    invites: invites.results || [],
  });
}

function inviteRole(value) {
  return ["admin", "clan_head", "member", "viewer"].includes(clean(value)) ? clean(value) : "viewer";
}

async function handleInviteCreate(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!canManageMembers(membership)) return json({ error: "Bạn không có quyền tạo lời mời." }, membership ? 403 : 401);
  const payload = await bodyJson(request);
  const role = inviteRole(payload.role);
  if (membership.role !== "owner" && role === "admin") return json({ error: "Chỉ chủ gia phả được mời Admin khác." }, 403);
  const personId = clean(payload.personId);
  if (["member", "clan_head"].includes(role) && !personId) return json({ error: "Vai trò này phải gắn với một người trong gia phả." }, 400);
  if (personId) {
    const exists = await env.DB.prepare("SELECT person_id FROM family_people WHERE family_id = ? AND person_id = ?")
      .bind(membership.family_id, personId).first();
    if (!exists) return json({ error: "Không tìm thấy danh tính đã chọn trong gia phả." }, 400);
  }
  const rawToken = base64Url(crypto.getRandomValues(new Uint8Array(24)));
  const expiresDays = Math.max(1, Math.min(30, Number(payload.expiresDays || 7)));
  const maxUses = Math.max(1, Math.min(100, Number(payload.maxUses || 1)));
  const expiresAt = new Date(Date.now() + expiresDays * 86400000).toISOString();
  const id = randomId("invite");
  await env.DB.prepare(
    `INSERT INTO family_invites (id, family_id, token_hash, role, person_id, expires_at, max_uses, use_count, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).bind(id, membership.family_id, await sha256(rawToken), role, personId || null, expiresAt, maxUses, membership.account.id, nowIso()).run();
  return json({ id, token: rawToken, familySlug: membership.slug, role, personId, expiresAt, maxUses }, 201);
}

async function handleInviteRevoke(request, env, id) {
  const membership = await membershipFromRequest(request, env);
  if (!canManageMembers(membership)) return json({ error: "Bạn không có quyền thu hồi lời mời." }, membership ? 403 : 401);
  await env.DB.prepare("UPDATE family_invites SET revoked_at = ? WHERE id = ? AND family_id = ?")
    .bind(nowIso(), clean(id), membership.family_id).run();
  return json({ ok: true });
}

async function handleMemberUpdate(request, env, accountId) {
  const membership = await membershipFromRequest(request, env);
  if (!canManageMembers(membership)) return json({ error: "Bạn không có quyền sửa phân quyền." }, membership ? 403 : 401);
  const target = await env.DB.prepare("SELECT role FROM family_memberships WHERE family_id = ? AND account_id = ? AND status = 'active'")
    .bind(membership.family_id, accountId).first();
  if (!target) return json({ error: "Không tìm thấy thành viên được cấp quyền." }, 404);
  if (target.role === "owner") return json({ error: "Không thể thay đổi quyền của chủ gia phả." }, 403);
  const payload = await bodyJson(request);
  const role = inviteRole(payload.role);
  if (membership.role !== "owner" && role === "admin") return json({ error: "Chỉ chủ gia phả được cấp quyền Admin." }, 403);
  const personId = clean(payload.personId);
  if (["member", "clan_head"].includes(role) && !personId) return json({ error: "Vai trò này phải gắn danh tính." }, 400);
  if (personId) {
    const exists = await env.DB.prepare("SELECT person_id FROM family_people WHERE family_id = ? AND person_id = ?")
      .bind(membership.family_id, personId).first();
    if (!exists) return json({ error: "Danh tính không thuộc gia phả này." }, 400);
  }
  await env.DB.prepare(
    "UPDATE family_memberships SET role = ?, person_id = ?, updated_at = ? WHERE family_id = ? AND account_id = ?",
  ).bind(role, personId || null, nowIso(), membership.family_id, accountId).run();
  return json({ ok: true });
}

async function handleMemberDelete(request, env, accountId) {
  const membership = await membershipFromRequest(request, env);
  if (!canManageMembers(membership)) return json({ error: "Bạn không có quyền thu hồi quyền truy cập." }, membership ? 403 : 401);
  const target = await env.DB.prepare("SELECT role FROM family_memberships WHERE family_id = ? AND account_id = ?")
    .bind(membership.family_id, accountId).first();
  if (!target) return json({ error: "Không tìm thấy thành viên." }, 404);
  if (target.role === "owner") return json({ error: "Không thể xóa chủ gia phả." }, 403);
  if (accountId === membership.account.id) return json({ error: "Không thể tự xóa quyền đang sử dụng." }, 400);
  await env.DB.prepare("UPDATE family_memberships SET status = 'revoked', updated_at = ? WHERE family_id = ? AND account_id = ?")
    .bind(nowIso(), membership.family_id, accountId).run();
  return json({ ok: true });
}

async function saveChangeRequest(env, membership, action, personId, payload) {
  const existing = await env.DB.prepare(
    `SELECT id FROM family_change_requests
     WHERE family_id = ? AND account_id = ? AND person_id = ? AND status = 'pending'
     ORDER BY created_at DESC LIMIT 1`,
  ).bind(membership.family_id, membership.account.id, personId).first();
  if (existing?.id) {
    await env.DB.prepare(
      `UPDATE family_change_requests SET action = ?, payload_json = ?, created_at = ?, reviewed_at = NULL,
       reviewed_by = NULL, review_note = NULL WHERE id = ?`,
    ).bind(action, JSON.stringify(payload), nowIso(), existing.id).run();
    return existing.id;
  }
  const id = randomId("change");
  await env.DB.prepare(
    `INSERT INTO family_change_requests (id, family_id, account_id, person_id, action, payload_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).bind(id, membership.family_id, membership.account.id, personId, action, JSON.stringify(payload), nowIso()).run();
  return id;
}

function requestJson(row, data) {
  let payload = {};
  try { payload = JSON.parse(row.payload_json || "{}"); } catch (error) { payload = {}; }
  const current = data.people.find((person) => person.id === row.person_id);
  const proposed = row.action === "create" ? payload.person : { ...current, ...(payload.changes || {}) };
  return {
    id: row.id,
    username: row.account_id,
    displayName: row.display_name || row.phone_display || "Thành viên",
    personId: row.person_id,
    personName: proposed?.fullName || current?.fullName || "Người mới",
    action: row.action,
    status: row.status,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
    reviewedBy: row.reviewed_by,
    reviewNote: row.review_note,
    changes: payload.changes || null,
    person: row.action === "create" ? payload.person || null : null,
  };
}

async function handleChangeRequestsList(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!membership || membership.role === "viewer") return json({ error: "Bạn không có quyền vào khu cập nhật." }, membership ? 403 : 401);
  const data = await readFamily(env, membership);
  const manage = canManageMembers(membership);
  const sql = manage
    ? `SELECT r.*, a.display_name, a.phone_display FROM family_change_requests r
       JOIN accounts a ON a.id = r.account_id WHERE r.family_id = ?
       ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 300`
    : `SELECT r.*, a.display_name, a.phone_display FROM family_change_requests r
       JOIN accounts a ON a.id = r.account_id WHERE r.family_id = ? AND r.account_id = ?
       ORDER BY r.created_at DESC LIMIT 100`;
  const statement = env.DB.prepare(sql);
  const result = manage
    ? await statement.bind(membership.family_id).all()
    : await statement.bind(membership.family_id, membership.account.id).all();
  return json({ requests: (result.results || []).map((row) => requestJson(row, data)) });
}

async function handleChangeRequestReview(request, env, id, decision) {
  const membership = await membershipFromRequest(request, env);
  if (!canManageMembers(membership)) return json({ error: "Chỉ chủ gia phả hoặc Admin được duyệt." }, membership ? 403 : 401);
  const row = await env.DB.prepare("SELECT * FROM family_change_requests WHERE id = ? AND family_id = ?")
    .bind(clean(id), membership.family_id).first();
  if (!row) return json({ error: "Không tìm thấy yêu cầu." }, 404);
  if (row.status !== "pending") return json({ error: "Yêu cầu đã được xử lý." }, 409);
  const payloadBody = await bodyJson(request);
  const note = clean(payloadBody.reviewNote).slice(0, 500);
  if (decision === "rejected") {
    await env.DB.prepare(
      "UPDATE family_change_requests SET status = 'rejected', reviewed_at = ?, reviewed_by = ?, review_note = ? WHERE id = ? AND status = 'pending'",
    ).bind(nowIso(), membership.account.id, note, row.id).run();
    return json({ ok: true, status: "rejected" });
  }
  let payload;
  try { payload = JSON.parse(row.payload_json || "{}"); } catch (error) { return json({ error: "Nội dung yêu cầu bị hỏng." }, 400); }
  const data = await readFamily(env, membership);
  if (row.action === "create") {
    if (data.people.some((person) => person.id === row.person_id)) return json({ error: "Người này đã được thêm." }, 409);
    await ensureCanAddPerson(env, membership, data);
    const person = await externalizePersonPhotos(env, membership, row.account_id, normalizePerson(payload.person || {}, row.person_id));
    if (!person.fullName) return json({ error: "Yêu cầu thiếu họ tên." }, 400);
    data.people.push(person);
    normalizeRelationships(data);
    const related = [person, ...data.people.filter((item) => person.spouseIds.includes(item.id))];
    await savePeople(env, membership.family_id, related);
  } else {
    const index = data.people.findIndex((person) => person.id === row.person_id);
    if (index < 0) return json({ error: "Thành viên cần sửa không còn tồn tại." }, 404);
    data.people[index] = await externalizePersonPhotos(
      env,
      membership,
      row.account_id,
      normalizePerson({ ...data.people[index], ...(payload.changes || {}) }, row.person_id),
    );
    await savePeople(env, membership.family_id, [data.people[index]]);
  }
  await env.DB.prepare(
    "UPDATE family_change_requests SET status = 'approved', reviewed_at = ?, reviewed_by = ?, review_note = ? WHERE id = ? AND status = 'pending'",
  ).bind(nowIso(), membership.account.id, note, row.id).run();
  await pruneUnusedPhotos(env, membership, data);
  return json({ ok: true, status: "approved", personId: row.person_id });
}

async function handlePeopleGet(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!membership) return json({ error: familySlugFromRequest(request) ? "Bạn chưa được cấp quyền xem gia phả này." : "Hãy chọn một gia phả." }, 401);
  const data = await readFamily(env, membership);
  return json({ ...data, family: familyPublicMeta(membership, data.people.length) });
}

async function handlePeopleCreate(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!membership || membership.role === "viewer") return json({ error: "Bạn không có quyền thêm người." }, membership ? 403 : 401);
  const data = await readFamily(env, membership);
  await ensureCanAddPerson(env, membership, data);
  const person = normalizePerson(await bodyJson(request));
  if (!person.fullName) return json({ error: "Vui lòng nhập họ tên." }, 400);
  if (!canEditAll(membership)) {
    if (membership.role !== "member" || !membership.person_id) return json({ error: "Tài khoản chưa được gắn danh tính." }, 403);
    const allowed = memberEditableIds(data, membership.person_id);
    const parents = [person.fatherId, person.motherId].filter(Boolean);
    if (!parents.length || parents.some((id) => !allowed.has(id))) return json({ error: "Bạn chỉ được đề nghị thêm con trong nhánh của mình." }, 403);
    person.spouseIds = [];
    await externalizePersonPhotos(env, membership, membership.account.id, person);
    const requestId = await saveChangeRequest(env, membership, "create", person.id, { person });
    return json({ id: person.id, pendingApproval: true, requestId }, 202);
  }
  await externalizePersonPhotos(env, membership, membership.account.id, person);
  data.people.push(person);
  normalizeRelationships(data);
  await savePeople(env, membership.family_id, [person, ...data.people.filter((item) => person.spouseIds.includes(item.id))]);
  return json(person, 201);
}

async function handlePeopleUpdate(request, env, id) {
  const membership = await membershipFromRequest(request, env);
  if (!membership || membership.role === "viewer") return json({ error: "Bạn không có quyền sửa thông tin." }, membership ? 403 : 401);
  const data = await readFamily(env, membership);
  const index = data.people.findIndex((person) => person.id === id);
  if (index < 0) return json({ error: "Không tìm thấy người này." }, 404);
  const previous = data.people[index];
  const updated = normalizePerson(await bodyJson(request), id);
  if (!updated.fullName) return json({ error: "Vui lòng nhập họ tên." }, 400);
  if (!canEditAll(membership)) {
    if (membership.role !== "member" || !membership.person_id || !memberEditableIds(data, membership.person_id).has(id)) {
      return json({ error: "Bạn chỉ được đề nghị sửa nhánh gia đình của mình." }, 403);
    }
    const changes = memberChanges(previous, updated);
    if (!Object.keys(changes).length) return json({ error: "Không có thông tin nào thay đổi." }, 400);
    await externalizePersonPhotos(env, membership, membership.account.id, updated);
    const storedChanges = memberChanges(previous, updated);
    const requestId = await saveChangeRequest(env, membership, "update", id, { changes: storedChanges });
    return json({ id, pendingApproval: true, requestId }, 202);
  }
  await externalizePersonPhotos(env, membership, membership.account.id, updated);
  const touchedIds = new Set([id, ...cleanArray(previous.spouseIds), ...cleanArray(updated.spouseIds)]);
  data.people[index] = updated;
  data.people.forEach((person) => {
    if (person.id === id) return;
    if (updated.spouseIds.includes(person.id) && !person.spouseIds.includes(id)) person.spouseIds.push(id);
    if (!updated.spouseIds.includes(person.id) && person.spouseIds.includes(id)) person.spouseIds = person.spouseIds.filter((item) => item !== id);
  });
  normalizeRelationships(data);
  await savePeople(env, membership.family_id, data.people.filter((person) => touchedIds.has(person.id)));
  await pruneUnusedPhotos(env, membership, data);
  return json(updated);
}

async function handlePeopleDelete(request, env, id) {
  const membership = await membershipFromRequest(request, env);
  if (!canEditAll(membership)) return json({ error: "Bạn không có quyền xóa người." }, membership ? 403 : 401);
  const data = await readFamily(env, membership);
  if (!data.people.some((person) => person.id === id)) return json({ error: "Không tìm thấy người này." }, 404);
  const changed = [];
  data.people = data.people.filter((person) => person.id !== id);
  data.people.forEach((person) => {
    const before = JSON.stringify([person.fatherId, person.motherId, person.spouseIds]);
    if (person.fatherId === id) person.fatherId = "";
    if (person.motherId === id) person.motherId = "";
    person.spouseIds = cleanArray(person.spouseIds).filter((value) => value !== id);
    if (before !== JSON.stringify([person.fatherId, person.motherId, person.spouseIds])) changed.push(person);
  });
  await env.DB.prepare("DELETE FROM family_people WHERE family_id = ? AND person_id = ?").bind(membership.family_id, id).run();
  await savePeople(env, membership.family_id, changed);
  await env.DB.prepare("UPDATE family_memberships SET person_id = NULL, updated_at = ? WHERE family_id = ? AND person_id = ?")
    .bind(nowIso(), membership.family_id, id).run();
  await pruneUnusedPhotos(env, membership, data);
  return json({ ok: true });
}

async function handleImport(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!canEditAll(membership)) return json({ error: "Bạn không có quyền nhập toàn bộ dữ liệu." }, membership ? 403 : 401);
  return json(await replaceFamily(env, membership, await bodyJson(request)));
}

async function handlePhotoUpload(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!membership || membership.role === "viewer") return json({ error: "Bạn không có quyền tải ảnh." }, membership ? 403 : 401);
  const payload = await bodyJson(request);
  return json({ url: await storePhotoDataUrl(env, membership, membership.account.id, payload.dataUrl) }, 201);
}

async function handlePhotoGet(request, env, id) {
  const account = await accountFromSession(request, env);
  if (!account) return json({ error: "Bạn cần đăng nhập để xem ảnh." }, 401);
  const row = await env.DB.prepare(
    "SELECT id, family_id, object_key, storage_shard, content_type FROM photos WHERE id = ?",
  ).bind(clean(id)).first();
  if (!row) return json({ error: "Không tìm thấy ảnh." }, 404);
  const access = await env.DB.prepare(
    "SELECT 1 AS allowed FROM family_memberships WHERE family_id = ? AND account_id = ? AND status = 'active'",
  ).bind(row.family_id, account.id).first();
  if (!access) return json({ error: "Bạn không có quyền xem ảnh này." }, 403);
  const object = await photoShard(env, row.storage_shard).prepare(
    "SELECT data, content_type, size_bytes FROM photo_objects WHERE object_key = ?",
  ).bind(row.object_key).first();
  if (!object) return json({ error: "Tệp ảnh không còn trong kho lưu trữ." }, 404);
  const bytes = bytesFromStoredBlob(object.data);
  if (!bytes.byteLength || bytes.byteLength !== Number(object.size_bytes)) {
    console.error("Invalid photo blob", row.id, row.storage_shard, bytes.byteLength, object.size_bytes);
    return json({ error: "Tệp ảnh trong kho lưu trữ không hợp lệ." }, 500);
  }
  const headers = new Headers({ "Content-Type": object.content_type || row.content_type });
  headers.set("Cache-Control", "private, max-age=86400");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(bytes, { headers });
}

async function handleStorage(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!canEditAll(membership)) return json({ error: "Bạn không có quyền xem dung lượng." }, membership ? 403 : 401);
  const people = await env.DB.prepare(
    "SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(json)), 0) AS bytes FROM family_people WHERE family_id = ?",
  ).bind(membership.family_id).first();
  const photos = await env.DB.prepare(
    "SELECT COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes FROM photos WHERE family_id = ?",
  ).bind(membership.family_id).first();
  const photoBytes = Number(photos?.bytes || 0);
  const quota = Number(membership.storage_limit_bytes || 0);
  const planRequest = await env.DB.prepare(
    `SELECT id, requested_person_limit, note, status, created_at, reviewed_at, review_note
     FROM family_plan_requests WHERE family_id = ? ORDER BY created_at DESC LIMIT 1`,
  ).bind(membership.family_id).first();
  return json({
    provider: "Cloudflare D1 Free (8 kho ảnh)",
    estimated: false,
    usedBytes: photoBytes,
    freeQuotaBytes: quota,
    remainingFreeBytes: Math.max(0, quota - photoBytes),
    usedPercent: quota ? Math.min(100, photoBytes / quota * 100) : 0,
    plan: membership.plan,
    personLimit: Number(membership.person_limit),
    supportContact: clean(env.SUPPORT_CONTACT),
    planRequest: planRequest ? {
      id: planRequest.id,
      requestedPersonLimit: Number(planRequest.requested_person_limit),
      note: planRequest.note,
      status: planRequest.status,
      createdAt: planRequest.created_at,
      reviewedAt: planRequest.reviewed_at,
      reviewNote: planRequest.review_note,
    } : null,
    parts: {
      familyBytes: Number(people?.bytes || 0),
      photoBytes,
      peopleCount: Number(people?.count || 0),
      photoCount: Number(photos?.count || 0),
    },
  });
}

async function handlePlanRequestCreate(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!canManageMembers(membership)) return json({ error: "Chỉ chủ hoặc Admin gia phả được gửi yêu cầu mở rộng." }, membership ? 403 : 401);
  const payload = await bodyJson(request);
  const requestedPersonLimit = Math.floor(Number(payload.requestedPersonLimit || 0));
  const currentLimit = Number(membership.person_limit || FREE_PERSON_LIMIT);
  if (!Number.isFinite(requestedPersonLimit) || requestedPersonLimit <= currentLimit || requestedPersonLimit > 100000) {
    return json({ error: `Số người đề nghị phải lớn hơn ${currentLimit} và không vượt quá 100.000.` }, 400);
  }
  const note = clean(payload.note).slice(0, 500);
  const pending = await env.DB.prepare(
    "SELECT id FROM family_plan_requests WHERE family_id = ? AND status = 'pending' LIMIT 1",
  ).bind(membership.family_id).first();
  const now = nowIso();
  if (pending?.id) {
    await env.DB.prepare(
      `UPDATE family_plan_requests SET account_id = ?, requested_person_limit = ?, note = ?, created_at = ?,
       reviewed_at = NULL, review_note = NULL WHERE id = ? AND family_id = ?`,
    ).bind(membership.account.id, requestedPersonLimit, note, now, pending.id, membership.family_id).run();
    return json({ ok: true, id: pending.id, requestedPersonLimit, updated: true });
  }
  const id = randomId("plan_request");
  await env.DB.prepare(
    `INSERT INTO family_plan_requests
      (id, family_id, account_id, requested_person_limit, note, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
  ).bind(id, membership.family_id, membership.account.id, requestedPersonLimit, note, now).run();
  return json({ ok: true, id, requestedPersonLimit, updated: false }, 201);
}

async function handleDiagnostics(request, env) {
  const membership = await membershipFromRequest(request, env);
  if (!canEditAll(membership)) return json({ error: "Bạn không có quyền kiểm tra dữ liệu." }, membership ? 403 : 401);
  const data = await readFamily(env, membership);
  return json({ ok: true, peopleCount: data.people.length, findings: familyDiagnostics(data) });
}

async function handlePlatformLogin(request, env) {
  const payload = await bodyJson(request);
  const phone = normalizePhone(payload.phone || payload.username);
  const password = clean(payload.password);
  if (!validVietnamPhone(phone) || !password) return json({ error: "Sai tài khoản quản trị hệ thống." }, 401);
  const account = await env.DB.prepare(
    `SELECT id, phone_display, display_name, password_hash, salt, iterations, status
     FROM platform_admin_accounts WHERE phone = ?`,
  ).bind(phone).first();
  let accountId = "";
  let user = null;
  if (account?.status === "active") {
    const expected = await passwordHash(password, fromBase64Url(account.salt), account.iterations || PASSWORD_ITERATIONS);
    if (expected === account.password_hash) {
      accountId = account.id;
      user = { id: account.id, displayName: account.display_name, phone: account.phone_display };
    }
  }
  const emergencyLogin = phone === normalizePhone(env.PLATFORM_ADMIN_PHONE)
    && password === clean(env.PLATFORM_ADMIN_PASSWORD) && !!clean(env.PLATFORM_ADMIN_PASSWORD);
  if (!accountId && !emergencyLogin) {
    return json({ error: "Sai tài khoản quản trị hệ thống." }, 401);
  }
  const token = await signSession(env, {
    scope: "account",
    platform: true,
    ...(accountId ? { accountId } : {}),
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 12,
  });
  return json({ ok: true, user }, 200, { "Set-Cookie": sessionCookie(token, 43200) });
}

async function handlePlatformMe(request, env) {
  if (!await platformFromSession(request, env)) return json({ authenticated: false, user: null });
  const session = await readSession(request, env);
  if (!session?.accountId) {
    return json({ authenticated: true, user: { displayName: "Quản trị nền tảng", phone: normalizePhone(env.PLATFORM_ADMIN_PHONE), emergency: true } });
  }
  const account = await env.DB.prepare(
    "SELECT id, phone_display, display_name FROM platform_admin_accounts WHERE id = ? AND status = 'active'",
  ).bind(session.accountId).first();
  return json({ authenticated: !!account, user: account ? { id: account.id, displayName: account.display_name, phone: account.phone_display } : null });
}

async function handlePlatformPasswordChange(request, env) {
  if (!await platformFromSession(request, env)) return json({ error: "Bạn cần đăng nhập quản trị hệ thống." }, 401);
  const session = await readSession(request, env);
  if (!session?.accountId) return json({ error: "Hãy đăng nhập bằng tài khoản quản trị nền tảng để đổi mật khẩu." }, 403);
  const payload = await bodyJson(request);
  const currentPassword = clean(payload.currentPassword);
  const newPassword = clean(payload.newPassword);
  if (newPassword.length < 10 || newPassword.length > 128) return json({ error: "Mật khẩu mới cần từ 10 đến 128 ký tự." }, 400);
  const account = await env.DB.prepare(
    `SELECT id, password_hash, salt, iterations FROM platform_admin_accounts
     WHERE id = ? AND status = 'active'`,
  ).bind(session.accountId).first();
  if (!account) return json({ error: "Không tìm thấy tài khoản quản trị nền tảng." }, 404);
  const expected = await passwordHash(currentPassword, fromBase64Url(account.salt), account.iterations || PASSWORD_ITERATIONS);
  if (expected !== account.password_hash) return json({ error: "Mật khẩu hiện tại không đúng." }, 400);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nextHash = await passwordHash(newPassword, salt, PASSWORD_ITERATIONS);
  await env.DB.prepare(
    "UPDATE platform_admin_accounts SET password_hash = ?, salt = ?, iterations = ?, updated_at = ? WHERE id = ?",
  ).bind(nextHash, base64Url(salt), PASSWORD_ITERATIONS, nowIso(), account.id).run();
  return json({ ok: true });
}

async function handlePlatformFamilies(request, env) {
  if (!await platformFromSession(request, env)) return json({ error: "Bạn cần đăng nhập quản trị hệ thống." }, 401);
  const result = await env.DB.prepare(
    `SELECT f.id, f.slug, f.name, f.plan, f.person_limit, f.storage_limit_bytes, f.status, f.created_at,
      a.phone_display AS owner_phone, a.display_name AS owner_name,
      (SELECT COUNT(*) FROM family_people p WHERE p.family_id = f.id) AS people_count,
      (SELECT COALESCE(SUM(size_bytes), 0) FROM photos ph WHERE ph.family_id = f.id) AS photo_bytes,
      (SELECT COUNT(*) FROM family_memberships m WHERE m.family_id = f.id AND m.status = 'active') AS member_count
     FROM families f JOIN accounts a ON a.id = f.owner_account_id
     ORDER BY f.created_at DESC LIMIT 1000`,
  ).all();
  const members = await env.DB.prepare(
    `SELECT m.family_id, a.id AS account_id, a.phone_display, a.display_name, a.status AS account_status,
      m.role, m.status AS membership_status, COALESCE(m.person_id, '') AS person_id, m.created_at
     FROM family_memberships m JOIN accounts a ON a.id = m.account_id
     ORDER BY m.family_id, CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at`,
  ).all();
  const requests = await env.DB.prepare(
    `SELECT r.id, r.family_id, r.requested_person_limit, r.note, r.created_at,
      a.display_name AS requester_name, a.phone_display AS requester_phone
     FROM family_plan_requests r JOIN accounts a ON a.id = r.account_id
     WHERE r.status = 'pending' ORDER BY r.created_at`,
  ).all();
  const platformAdmins = await env.DB.prepare(
    `SELECT id, phone_display, display_name, status
     FROM platform_admin_accounts ORDER BY created_at`,
  ).all();
  const accountsByFamily = new Map();
  for (const row of members.results || []) {
    const list = accountsByFamily.get(row.family_id) || [];
    list.push({
      id: row.account_id,
      displayName: row.display_name,
      phone: row.phone_display,
      role: row.role,
      personId: clean(row.person_id),
      accountStatus: row.account_status,
      membershipStatus: row.membership_status,
      createdAt: row.created_at,
    });
    accountsByFamily.set(row.family_id, list);
  }
  const requestByFamily = new Map((requests.results || []).map((row) => [row.family_id, {
    id: row.id,
    requestedPersonLimit: Number(row.requested_person_limit),
    note: row.note,
    requesterName: row.requester_name,
    requesterPhone: row.requester_phone,
    createdAt: row.created_at,
  }]));
  const families = (result.results || []).map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    plan: row.plan,
    personLimit: Number(row.person_limit),
    storageLimitBytes: Number(row.storage_limit_bytes),
    status: row.status,
    ownerPhone: row.owner_phone,
    ownerName: row.owner_name,
    peopleCount: Number(row.people_count),
    photoBytes: Number(row.photo_bytes),
    memberCount: Number(row.member_count),
    createdAt: row.created_at,
    accounts: accountsByFamily.get(row.id) || [],
    pendingRequest: requestByFamily.get(row.id) || null,
  }));
  return json({
    globalStorageLimitBytes: Math.max(0, Number(env.GLOBAL_STORAGE_LIMIT_BYTES || DEFAULT_GLOBAL_STORAGE_LIMIT_BYTES)),
    pendingRequestCount: requestByFamily.size,
    platformAdmins: (platformAdmins.results || []).map((account) => ({
      id: account.id,
      phone: account.phone_display,
      displayName: account.display_name,
      status: account.status,
    })),
    families,
  });
}

async function handlePlatformPlanRequestReview(request, env, id, decision) {
  if (!await platformFromSession(request, env)) return json({ error: "Bạn cần đăng nhập quản trị hệ thống." }, 401);
  const payload = await bodyJson(request);
  const reviewNote = clean(payload.reviewNote).slice(0, 500);
  const planRequest = await env.DB.prepare(
    `SELECT r.id, r.family_id, r.requested_person_limit, r.status, f.person_limit, f.name
     FROM family_plan_requests r JOIN families f ON f.id = r.family_id
     WHERE r.id = ?`,
  ).bind(clean(id)).first();
  if (!planRequest || planRequest.status !== "pending") return json({ error: "Yêu cầu không còn ở trạng thái chờ duyệt." }, 404);
  const now = nowIso();
  if (decision === "rejected") {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE family_plan_requests SET status = 'rejected', reviewed_at = ?, review_note = ? WHERE id = ? AND status = 'pending'",
      ).bind(now, reviewNote, planRequest.id),
      env.DB.prepare(
        "INSERT INTO platform_audit_log (id, action, family_id, detail_json, created_at) VALUES (?, 'reject-plan-request', ?, ?, ?)",
      ).bind(randomId("audit"), planRequest.family_id, JSON.stringify({ requestId: planRequest.id, reviewNote }), now),
    ]);
    return json({ ok: true, status: "rejected" });
  }
  const approvedLimit = Math.max(Number(planRequest.person_limit || 0), Number(planRequest.requested_person_limit));
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE families SET plan = 'extended', person_limit = ?, updated_at = ? WHERE id = ?",
    ).bind(approvedLimit, now, planRequest.family_id),
    env.DB.prepare(
      "UPDATE family_plan_requests SET status = 'approved', reviewed_at = ?, review_note = ? WHERE id = ? AND status = 'pending'",
    ).bind(now, reviewNote, planRequest.id),
    env.DB.prepare(
      "INSERT INTO platform_audit_log (id, action, family_id, detail_json, created_at) VALUES (?, 'approve-plan-request', ?, ?, ?)",
    ).bind(randomId("audit"), planRequest.family_id, JSON.stringify({ requestId: planRequest.id, approvedLimit, reviewNote }), now),
  ]);
  return json({ ok: true, status: "approved", personLimit: approvedLimit });
}

async function handlePlatformFamilyUpdate(request, env, id) {
  if (!await platformFromSession(request, env)) return json({ error: "Bạn cần đăng nhập quản trị hệ thống." }, 401);
  const payload = await bodyJson(request);
  const plan = payload.plan === "extended" ? "extended" : "free";
  const personLimit = Math.max(1, Math.min(100000, Number(payload.personLimit || (plan === "free" ? FREE_PERSON_LIMIT : 1000))));
  const storageLimitMb = Math.max(0, Math.min(475, Number(payload.storageLimitMb || (plan === "free" ? 20 : 100))));
  const status = payload.status === "suspended" ? "suspended" : "active";
  if (plan === "free" && personLimit > FREE_PERSON_LIMIT) return json({ error: `Gói miễn phí không được vượt ${FREE_PERSON_LIMIT} người.` }, 400);
  const family = await env.DB.prepare("SELECT id FROM families WHERE id = ?").bind(clean(id)).first();
  if (!family) return json({ error: "Không tìm thấy gia phả." }, 404);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE families SET plan = ?, person_limit = ?, storage_limit_bytes = ?, status = ?, updated_at = ? WHERE id = ?",
    ).bind(plan, personLimit, Math.round(storageLimitMb * 1024 * 1024), status, nowIso(), id),
    env.DB.prepare(
      "INSERT INTO platform_audit_log (id, action, family_id, detail_json, created_at) VALUES (?, 'update-plan', ?, ?, ?)",
    ).bind(randomId("audit"), id, JSON.stringify({ plan, personLimit, storageLimitMb, status }), nowIso()),
  ]);
  return json({ ok: true, plan, personLimit, storageLimitMb, status });
}

async function deletePhotoObjects(env, rows) {
  for (let shard = 1; shard <= PHOTO_SHARD_COUNT; shard += 1) {
    const objects = rows.filter((row) => Number(row.storage_shard) === shard);
    for (let offset = 0; offset < objects.length; offset += 80) {
      const statements = objects.slice(offset, offset + 80).map((row) => photoShard(env, shard)
        .prepare("DELETE FROM photo_objects WHERE object_key = ?")
        .bind(row.object_key));
      if (statements.length) await photoShard(env, shard).batch(statements);
    }
  }
}

async function handlePlatformFamilyDelete(request, env, id) {
  if (!await platformFromSession(request, env)) return json({ error: "Bạn cần đăng nhập quản trị hệ thống." }, 401);
  const payload = await bodyJson(request);
  const family = await env.DB.prepare(
    `SELECT f.id, f.name, f.slug, f.owner_account_id, a.display_name AS owner_name,
      a.phone_display AS owner_phone,
      (SELECT COUNT(*) FROM family_people p WHERE p.family_id = f.id) AS people_count,
      (SELECT COUNT(*) FROM family_memberships m WHERE m.family_id = f.id) AS member_count
     FROM families f JOIN accounts a ON a.id = f.owner_account_id
     WHERE f.id = ?`,
  ).bind(clean(id)).first();
  if (!family) return json({ error: "Không tìm thấy gia phả." }, 404);
  if (clean(payload.confirmName) !== clean(family.name)) {
    return json({ error: "Tên xác nhận không khớp. Gia phả chưa bị xóa." }, 400);
  }

  const photos = await env.DB.prepare(
    "SELECT object_key, storage_shard, size_bytes FROM photos WHERE family_id = ?",
  ).bind(family.id).all();
  const photoRows = photos.results || [];
  await deletePhotoObjects(env, photoRows);

  const detail = {
    name: family.name,
    slug: family.slug,
    ownerAccountId: family.owner_account_id,
    ownerName: family.owner_name,
    ownerPhone: family.owner_phone,
    peopleCount: Number(family.people_count || 0),
    memberCount: Number(family.member_count || 0),
    photoCount: photoRows.length,
    photoBytes: photoRows.reduce((sum, row) => sum + Number(row.size_bytes || 0), 0),
  };
  const deletedAt = nowIso();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM family_plan_requests WHERE family_id = ?").bind(family.id),
    env.DB.prepare("DELETE FROM family_change_requests WHERE family_id = ?").bind(family.id),
    env.DB.prepare("DELETE FROM family_invites WHERE family_id = ?").bind(family.id),
    env.DB.prepare("DELETE FROM family_people WHERE family_id = ?").bind(family.id),
    env.DB.prepare("DELETE FROM family_memberships WHERE family_id = ?").bind(family.id),
    env.DB.prepare("DELETE FROM photos WHERE family_id = ?").bind(family.id),
    env.DB.prepare("DELETE FROM families WHERE id = ?").bind(family.id),
    env.DB.prepare(
      "INSERT INTO platform_audit_log (id, action, family_id, detail_json, created_at) VALUES (?, 'delete-family', ?, ?, ?)",
    ).bind(randomId("audit"), family.id, JSON.stringify(detail), deletedAt),
  ]);
  return json({ ok: true, deletedFamily: { id: family.id, name: family.name } });
}

export async function onRequest(context) {
  try {
    const { request, env } = context;
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = url.pathname.replace(/^\/+/, "").replace(/^api\/?/, "").replace(/\/+$/, "");
    const parts = path.split("/").filter(Boolean);

    if (["POST", "PUT", "PATCH", "DELETE"].includes(method) && !mutationOriginAllowed(request)) {
      return json({ error: "Yêu cầu không cùng nguồn với website." }, 403);
    }

    if (method === "GET" && path === "config") return await handleConfig(request, env);
    if (method === "GET" && path === "viewer-session") return await handleSession(request, env);
    if (method === "GET" && path === "session") return await handleSession(request, env);
    if (method === "GET" && path === "me") return await handleAdminMe(request, env);
    if (method === "POST" && path === "register") return await handleRegister(request, env);
    if (method === "POST" && ["login", "view-login"].includes(path)) return await handleLogin(request, env);
    if (method === "POST" && ["logout", "view-logout"].includes(path)) {
      return new Response(null, { status: 204, headers: { "Set-Cookie": clearSessionCookie() } });
    }
    if (method === "POST" && path === "families") return await handleFamiliesCreate(request, env);
    if (method === "GET" && parts[0] === "invites" && parts[1] === "info" && parts[2]) return await handleInviteInfo(request, env, decodeURIComponent(parts[2]));
    if (method === "POST" && path === "invites/accept") return await handleInviteAccept(request, env);

    if (method === "GET" && path === "admin/users") return await handleMembersList(request, env);
    if (method === "POST" && path === "admin/users") return await handleInviteCreate(request, env);
    if (method === "PUT" && parts[0] === "admin" && parts[1] === "users" && parts[2]) return await handleMemberUpdate(request, env, decodeURIComponent(parts[2]));
    if (method === "DELETE" && parts[0] === "admin" && parts[1] === "users" && parts[2]) return await handleMemberDelete(request, env, decodeURIComponent(parts[2]));
    if (method === "DELETE" && parts[0] === "invites" && parts[1]) return await handleInviteRevoke(request, env, decodeURIComponent(parts[1]));
    if (method === "GET" && path === "admin/storage") return await handleStorage(request, env);
    if (method === "POST" && path === "admin/plan-request") return await handlePlanRequestCreate(request, env);
    if (method === "GET" && path === "admin/diagnostics") return await handleDiagnostics(request, env);

    if (method === "GET" && path === "change-requests") return await handleChangeRequestsList(request, env);
    if (method === "POST" && parts[0] === "change-requests" && parts[1] && parts[2] === "approve") return await handleChangeRequestReview(request, env, decodeURIComponent(parts[1]), "approved");
    if (method === "POST" && parts[0] === "change-requests" && parts[1] && parts[2] === "reject") return await handleChangeRequestReview(request, env, decodeURIComponent(parts[1]), "rejected");

    if (method === "GET" && path === "people") return await handlePeopleGet(request, env);
    if (method === "POST" && path === "people") return await handlePeopleCreate(request, env);
    if (method === "PUT" && parts[0] === "people" && parts[1]) return await handlePeopleUpdate(request, env, decodeURIComponent(parts[1]));
    if (method === "DELETE" && parts[0] === "people" && parts[1]) return await handlePeopleDelete(request, env, decodeURIComponent(parts[1]));
    if (method === "POST" && path === "import") return await handleImport(request, env);
    if (method === "POST" && path === "photos") return await handlePhotoUpload(request, env);
    if (method === "GET" && parts[0] === "photos" && parts[1]) return await handlePhotoGet(request, env, decodeURIComponent(parts[1]));

    if (method === "POST" && path === "platform/login") return await handlePlatformLogin(request, env);
    if (method === "GET" && path === "platform/me") return await handlePlatformMe(request, env);
    if (method === "POST" && path === "platform/password") return await handlePlatformPasswordChange(request, env);
    if (method === "GET" && path === "platform/families") return await handlePlatformFamilies(request, env);
    if (method === "POST" && parts[0] === "platform" && parts[1] === "plan-requests" && parts[2] && parts[3] === "approve") return await handlePlatformPlanRequestReview(request, env, decodeURIComponent(parts[2]), "approved");
    if (method === "POST" && parts[0] === "platform" && parts[1] === "plan-requests" && parts[2] && parts[3] === "reject") return await handlePlatformPlanRequestReview(request, env, decodeURIComponent(parts[2]), "rejected");
    if (method === "PUT" && parts[0] === "platform" && parts[1] === "families" && parts[2]) return await handlePlatformFamilyUpdate(request, env, decodeURIComponent(parts[2]));
    if (method === "DELETE" && parts[0] === "platform" && parts[1] === "families" && parts[2]) return await handlePlatformFamilyDelete(request, env, decodeURIComponent(parts[2]));

    return json({ error: "Không tìm thấy." }, 404);
  } catch (error) {
    if (error?.expose) return json({ error: error.message }, error.status || 400);
    const code = randomId("err");
    console.error(code, error?.stack || error?.message || error);
    return json({ error: `Lỗi máy chủ. Mã lỗi: ${code}` }, 500);
  }
}
