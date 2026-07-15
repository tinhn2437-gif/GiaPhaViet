import assert from "node:assert/strict";
import { canEditAll, canManageMembers, frontendRole, normalizePhone, validVietnamPhone } from "../functions/_lib/core.js";
import { memberChanges, memberEditableIds, normalizePerson } from "../functions/_lib/family.js";

assert.equal(normalizePhone("+84 912 345 678"), "0912345678");
assert.equal(normalizePhone("84-912-345-678"), "0912345678");
assert.equal(validVietnamPhone("0912345678"), true);
assert.equal(validVietnamPhone("123"), false);

assert.equal(frontendRole({ role: "owner" }), "admin");
assert.equal(canEditAll({ role: "clan_head" }), true);
assert.equal(canEditAll({ role: "member" }), false);
assert.equal(canManageMembers({ role: "admin" }), true);
assert.equal(canManageMembers({ role: "clan_head" }), false);

const family = {
  people: [
    { id: "self", spouseIds: ["wife"] },
    { id: "wife", spouseIds: ["self"] },
    { id: "child-a", fatherId: "self", motherId: "wife", spouseIds: ["child-spouse"] },
    { id: "child-spouse", spouseIds: ["child-a"] },
    { id: "child-b", fatherId: "", motherId: "wife", spouseIds: [] },
    { id: "grandchild", fatherId: "child-a", motherId: "child-spouse", spouseIds: [] },
    { id: "great-grandchild", fatherId: "grandchild", spouseIds: [] },
  ],
};
const editable = memberEditableIds(family, "self");
assert.deepEqual([...editable].sort(), ["child-a", "child-b", "child-spouse", "grandchild", "great-grandchild", "self", "wife"]);

const living = normalizePerson({ fullName: "Người còn sống", graveAddress: "Địa chỉ không được lưu" });
assert.equal(living.graveAddress, "");
const deceased = normalizePerson({ fullName: "Người đã mất", deathDate: "2020", graveAddress: "Địa chỉ phần mộ mẫu" });
assert.equal(deceased.graveAddress, "Địa chỉ phần mộ mẫu");

const changes = memberChanges(
  { fullName: "Tên cũ", fatherId: "father", spouseIds: ["wife"], job: "Nông dân" },
  { fullName: "Tên mới", fatherId: "other", spouseIds: [], job: "Nông dân" },
);
assert.deepEqual(changes, { fullName: "Tên mới" });

console.log("Account identity and permission regression passed.");

