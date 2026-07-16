import assert from "node:assert/strict";

const baseUrl = process.env.TEST_BASE_URL || "http://127.0.0.1:8790";
const seed = String(Date.now()).slice(-8);

function phone(offset) {
  return "09" + String((Number(seed) + offset) % 100000000).padStart(8, "0");
}

async function api(path, { cookie = "", family = "", method = "GET", body } = {}) {
  const headers = { Origin: baseUrl };
  if (cookie) headers.Cookie = cookie;
  if (family) headers["X-Family-Slug"] = family;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(baseUrl + "/api/" + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.includes("application/json") ? await response.json() : await response.text();
  return {
    status: response.status,
    data: payload,
    cookie: (response.headers.get("set-cookie") || "").split(";")[0],
  };
}

const first = await api("register", {
  method: "POST",
  body: {
    phone: phone(0),
    password: "IntegrationPassword!2026",
    displayName: "Family A Owner",
    familyName: "Integration Family A",
  },
});
assert.equal(first.status, 201, JSON.stringify(first.data));
assert.ok(first.cookie.startsWith("gp_session="));
const familyA = first.data.family.slug;

const second = await api("register", {
  method: "POST",
  body: {
    phone: phone(1),
    password: "IntegrationPassword!2026",
    displayName: "Family B Owner",
    familyName: "Integration Family B",
  },
});
assert.equal(second.status, 201, JSON.stringify(second.data));
const familyB = second.data.family.slug;

for (let index = 1; index <= 10; index += 1) {
  const created = await api("people", {
    method: "POST",
    cookie: first.cookie,
    family: familyA,
    body: { id: "person-" + index, fullName: "Member " + index, gender: index % 2 ? "male" : "female" },
  });
  assert.equal(created.status, 201, "Cannot create person " + index + ": " + JSON.stringify(created.data));
}

const eleventh = await api("people", {
  method: "POST",
  cookie: first.cookie,
  family: familyA,
  body: { id: "person-11", fullName: "Eleventh member", gender: "male" },
});
assert.equal(eleventh.status, 403);
assert.match(eleventh.data.error, /10/);

const ownerACannotReadB = await api("people", { cookie: first.cookie, family: familyB });
assert.equal(ownerACannotReadB.status, 401);
const ownerBCannotReadA = await api("people", { cookie: second.cookie, family: familyA });
assert.equal(ownerBCannotReadA.status, 401);

const familyAData = await api("people", { cookie: first.cookie, family: familyA });
assert.equal(familyAData.status, 200);
assert.equal(familyAData.data.people.length, 10);

const uploadedPhoto = await api("photos", {
  method: "POST",
  cookie: first.cookie,
  family: familyA,
  body: { dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" },
});
assert.equal(uploadedPhoto.status, 201, JSON.stringify(uploadedPhoto.data));
assert.match(uploadedPhoto.data.url, /^\/api\/photos\/photo_/);
const photoPath = uploadedPhoto.data.url.replace(/^\/api\//, "");
const ownerPhoto = await api(photoPath, { cookie: first.cookie, family: familyA });
assert.equal(ownerPhoto.status, 200);
assert.ok(ownerPhoto.data.length > 0);
assert.equal((await api(photoPath, { cookie: second.cookie, family: familyA })).status, 403);

const invite = await api("admin/users", {
  method: "POST",
  cookie: first.cookie,
  family: familyA,
  body: { role: "viewer", expiresDays: 7, maxUses: 1 },
});
assert.equal(invite.status, 201, JSON.stringify(invite.data));
assert.ok(invite.data.token);

const joined = await api("invites/accept", {
  method: "POST",
  cookie: second.cookie,
  body: { inviteToken: invite.data.token },
});
assert.equal(joined.status, 200, JSON.stringify(joined.data));

const ownerBCanReadAfterInvite = await api("people", { cookie: second.cookie, family: familyA });
assert.equal(ownerBCanReadAfterInvite.status, 200);
assert.equal(ownerBCanReadAfterInvite.data.people.length, 10);
assert.equal((await api(photoPath, { cookie: second.cookie, family: familyA })).status, 200);

const viewerCannotWrite = await api("people", {
  method: "POST",
  cookie: second.cookie,
  family: familyA,
  body: { id: "blocked", fullName: "Forbidden member" },
});
assert.equal(viewerCannotWrite.status, 403);

const viewerCannotUpload = await api("photos", {
  method: "POST",
  cookie: second.cookie,
  family: familyA,
  body: { dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
});
assert.equal(viewerCannotUpload.status, 403);

const requestedExpansion = await api("admin/plan-request", {
  method: "POST",
  cookie: first.cookie,
  family: familyA,
  body: { requestedPersonLimit: 25, note: "Integration expansion request" },
});
assert.equal(requestedExpansion.status, 201, JSON.stringify(requestedExpansion.data));
assert.equal(requestedExpansion.data.requestedPersonLimit, 25);

const ownerAStorage = await api("admin/storage", { cookie: first.cookie, family: familyA });
assert.equal(ownerAStorage.status, 200);
assert.equal(ownerAStorage.data.planRequest.status, "pending");
assert.equal(ownerAStorage.data.planRequest.requestedPersonLimit, 25);

const viewerCannotRequestExpansion = await api("admin/plan-request", {
  method: "POST",
  cookie: second.cookie,
  family: familyA,
  body: { requestedPersonLimit: 50 },
});
assert.equal(viewerCannotRequestExpansion.status, 403);

const ownerBStorage = await api("admin/storage", { cookie: second.cookie, family: familyB });
assert.equal(ownerBStorage.status, 200);
assert.equal(ownerBStorage.data.planRequest, null);

console.log("Multi-tenant live integration passed.");
