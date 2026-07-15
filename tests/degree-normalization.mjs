import assert from "node:assert/strict";
import fs from "node:fs";
import { normalizeEducationLevel, normalizePerson } from "../functions/_lib/family.js";

const university = "Đại học";
const bachelor = "Cử nhân";

assert.equal(normalizeEducationLevel(university), university);
const person = normalizePerson({ fullName: "Test", educationLevel: university });
assert.equal(person.educationLevel, university);
assert.equal(person.academicDegree, bachelor);
assert.equal(person.academicRank, "");
assert.equal(person.academicTitle, bachelor);

const professor = normalizePerson({
  fullName: "Professor",
  educationLevel: university,
  academicDegree: "Tiến sĩ",
  academicRank: "PGS",
});
assert.equal(professor.academicRank, "PGS");
assert.equal(professor.academicDegree, "Tiến sĩ");
assert.equal(professor.academicTitle, "PGS");

assert.throws(
  () => normalizePerson({ fullName: "Test", educationLevel: "invalid" }),
  (error) => error?.expose === true && error?.status === 400,
);

const appSource = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const degreeHelper = appSource.match(/function academicDegreeFor\(person\) \{[\s\S]*?\n\}/)[0];
const rankHelper = appSource.match(/function academicRankFor\(person\) \{[\s\S]*?\n\}/)[0];
const displayHelper = appSource.match(/function academicDisplay\(person\) \{[\s\S]*?\n\}/)[0];
const { academicDisplay } = new Function(
  `${degreeHelper}\n${rankHelper}\n${displayHelper}\nreturn { academicDisplay };`,
)();
assert.equal(academicDisplay({ academicRank: "PGS", academicDegree: "Tiến sĩ" }), "PGS · Tiến sĩ");

console.log("Degree normalization regression passed.");

