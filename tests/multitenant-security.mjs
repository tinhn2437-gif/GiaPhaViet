import assert from "node:assert/strict";
import fs from "node:fs";

const api = fs.readFileSync(new URL("../functions/api/[[path]].js", import.meta.url), "utf8");
const schema = fs.readFileSync(new URL("../cloudflare-schema.sql", import.meta.url), "utf8");
const app = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

for (const table of ["family_memberships", "family_people", "photos", "family_change_requests", "family_invites"]) {
  const block = schema.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`));
  assert.ok(block, `Missing table ${table}`);
  assert.match(block[0], /family_id TEXT NOT NULL/);
}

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
assert.match(app, /"X-Family-Slug": state\.familySlug/);
assert.doesNotMatch(app, /0382967057|Nguyễn Hữu|Kỳ Văn/);

console.log("Multi-tenant isolation and quota regression passed.");
