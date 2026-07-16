import assert from "node:assert/strict";
import fs from "node:fs";

const api = fs.readFileSync(new URL("../functions/api/[[path]].js", import.meta.url), "utf8");
const core = fs.readFileSync(new URL("../functions/_lib/core.js", import.meta.url), "utf8");
const schema = fs.readFileSync(new URL("../cloudflare-schema.sql", import.meta.url), "utf8");
const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const build = fs.readFileSync(new URL("../export_static.py", import.meta.url), "utf8");

for (const table of ["family_memberships", "family_people", "photos", "family_change_requests", "family_invites", "family_plan_requests"]) {
  const block = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
  assert.ok(block, `Missing table ${table}`);
  assert.match(block[0], /family_id TEXT NOT NULL/);
}
assert.match(schema, /CREATE TABLE IF NOT EXISTS platform_admin_accounts/);

assert.match(api, /membershipFromRequest\(request, env\)/);
assert.match(api, /WHERE family_id = \? AND person_id = \?/);
assert.match(api, /WHERE id = \? AND family_id = \?/);
assert.match(api, /data\.people\.length \+ extra > Number\(membership\.person_limit/);
assert.match(api, /env\[`PHOTOS_\$\{shard\}`\]/);
assert.match(api, /INSERT INTO photo_objects/);
assert.match(api, /storage_shard/);
assert.match(api, /DEFAULT_GLOBAL_STORAGE_LIMIT_BYTES/);
assert.match(api, /globalUsed \+ parsed\.bytes\.byteLength > globalLimit/);
assert.match(api, /family_memberships WHERE family_id = \? AND account_id = \? AND status = 'active'/);
assert.match(api, /const MAX_FAMILIES_PER_OWNER = 1/);
assert.match(api, /platformFromSession\(request, env\)[\s\S]*handlePlatformFamilyDelete/);
assert.match(api, /DELETE FROM families WHERE id = \?/);
assert.match(api, /'delete-family'/);
assert.match(api, /handlePlanRequestCreate/);
assert.match(api, /requested_person_limit/);
assert.match(api, /handlePlatformPlanRequestReview/);
assert.match(api, /accountsByFamily/);
assert.match(api, /platform_admin_accounts/);
assert.match(api, /handlePlatformPasswordChange/);
assert.match(api, /platformAdmins/);
assert.match(core, /platform_admin_accounts/);
assert.match(app, /"X-Family-Slug": state\.familySlug/);
assert.doesNotMatch(app, /0382967057|Nguyễn Hữu|Kỳ Văn/);
assert.doesNotMatch(app, /Các gia phả|Tạo thêm gia phả/);
assert.match(app, /Quản trị hệ thống Gia Phả Việt/);
assert.match(app, /deletePlatformFamily/);
assert.match(app, /Danh sách.*tài khoản/);
assert.match(app, /reviewPlatformPlanRequest/);
assert.match(app, /changePlatformPassword/);
assert.match(app, /platform-admins-panel/);
assert.match(build, /OUT_DIR \/ "platform\.html"/);
assert.match(build, /OUT_DIR \/ "admin\.html"/);

console.log("Multi-tenant isolation and quota regression passed.");
