import { clean, cleanArray, publicError, randomId } from "./core.js";

function normalizedChoiceKey(value) {
  return clean(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeEducationLevel(value) {
  const key = normalizedChoiceKey(value);
  if (key === "pho thong") return "Phổ thông";
  if (key === "cao dang") return "Cao đẳng";
  if (key === "dai hoc") return "Đại học";
  return "";
}

export function normalizeAcademicDegree(value) {
  const key = normalizedChoiceKey(value);
  if (key === "cu nhan") return "Cử nhân";
  if (key === "thac si") return "Thạc sĩ";
  if (key === "tien si") return "Tiến sĩ";
  return "";
}

export function normalizeAcademicRank(value) {
  const key = normalizedChoiceKey(value);
  if (["pgs", "pho giao su", "pho giao su pgs"].includes(key)) return "PGS";
  if (["gs", "giao su", "giao su gs"].includes(key)) return "GS";
  return "";
}

export function academicDegreeFor(educationLevel, academicDegree) {
  if (academicDegree === "Cử nhân" && !["Cao đẳng", "Đại học"].includes(educationLevel)) return "";
  return academicDegree || (["Cao đẳng", "Đại học"].includes(educationLevel) ? "Cử nhân" : "");
}

export function normalizePerson(payload, existingId = "") {
  const rawEducationLevel = clean(payload.educationLevel);
  const rawAcademicDegree = clean(payload.academicDegree);
  const rawAcademicRank = clean(payload.academicRank);
  const legacyTitle = clean(payload.academicTitle);
  const educationLevel = normalizeEducationLevel(rawEducationLevel);
  if (rawEducationLevel && !educationLevel) throw publicError("Trình độ không hợp lệ.", 400);
  if (rawAcademicDegree && !normalizeAcademicDegree(rawAcademicDegree)) throw publicError("Học vị không hợp lệ.", 400);
  if (rawAcademicRank && !normalizeAcademicRank(rawAcademicRank)) throw publicError("Học hàm không hợp lệ.", 400);
  const academicDegree = academicDegreeFor(
    educationLevel,
    normalizeAcademicDegree(rawAcademicDegree) || normalizeAcademicDegree(legacyTitle),
  );
  const academicRank = normalizeAcademicRank(rawAcademicRank) || normalizeAcademicRank(legacyTitle);
  const person = {
    id: existingId || clean(payload.id) || randomId("p"),
    fullName: clean(payload.fullName).slice(0, 120),
    gender: ["Nam", "Nữ", "Khác"].includes(clean(payload.gender)) ? clean(payload.gender) : "Khác",
    birthDate: clean(payload.birthDate).slice(0, 40),
    deathDate: clean(payload.deathDate).slice(0, 60),
    marriageYear: clean(payload.marriageYear).slice(0, 20),
    familyRole: clean(payload.familyRole).slice(0, 40) || "Khác",
    hometown: clean(payload.hometown).slice(0, 300),
    currentResidence: clean(payload.currentResidence).slice(0, 300),
    daughterInLawFather: clean(payload.daughterInLawFather).slice(0, 120),
    daughterInLawMother: clean(payload.daughterInLawMother).slice(0, 120),
    daughterHusbandName: clean(payload.daughterHusbandName).slice(0, 120),
    daughterMarriedAddress: clean(payload.daughterMarriedAddress).slice(0, 300),
    daughterChildrenCount: clean(payload.daughterChildrenCount).slice(0, 5),
    address: clean(payload.address).slice(0, 300),
    job: clean(payload.job).slice(0, 200),
    educationLevel,
    academicDegree,
    academicRank,
    academicTitle: academicRank || academicDegree,
    achievements: cleanArray(payload.achievements).slice(0, 100).map((item) => item.slice(0, 500)),
    fatherId: clean(payload.fatherId),
    motherId: clean(payload.motherId),
    spouseIds: cleanArray(payload.spouseIds),
    photo: clean(payload.photo).slice(0, 1000),
    galleryPhotos: cleanArray(payload.galleryPhotos).slice(0, 20).map((item) => item.slice(0, 1000)),
    graveLocation: clean(payload.graveLocation).slice(0, 300),
    graveAddress: clean(payload.graveAddress).slice(0, 300),
    graveMapUrl: clean(payload.graveMapUrl).slice(0, 1000),
    graveNotes: clean(payload.graveNotes).slice(0, 2000),
    gravePhoto: clean(payload.gravePhoto).slice(0, 1000),
    notes: clean(payload.notes).slice(0, 4000),
  };
  if (person.familyRole !== "Con gái") {
    person.daughterHusbandName = "";
    person.daughterMarriedAddress = "";
    person.daughterChildrenCount = "";
  }
  if (!person.deathDate) {
    person.graveLocation = "";
    person.graveAddress = "";
    person.graveMapUrl = "";
    person.graveNotes = "";
    person.gravePhoto = "";
  }
  return person;
}

export function normalizeRelationships(data) {
  const people = Array.isArray(data.people) ? data.people : [];
  people.forEach((person) => { person.id = clean(person.id) || randomId("p"); });
  const ids = new Set(people.map((person) => person.id));
  people.forEach((person) => {
    if (person.fatherId === person.id || !ids.has(person.fatherId)) person.fatherId = "";
    if (person.motherId === person.id || !ids.has(person.motherId)) person.motherId = "";
    person.spouseIds = [...new Set(cleanArray(person.spouseIds))].filter((id) => id !== person.id && ids.has(id));
  });
  const byId = new Map(people.map((person) => [person.id, person]));
  people.forEach((person) => person.spouseIds.forEach((spouseId) => {
    const spouse = byId.get(spouseId);
    if (spouse && !spouse.spouseIds.includes(person.id)) spouse.spouseIds.push(person.id);
  }));
}

export function normalizeFamilyPayload(payload, defaultName) {
  const people = (Array.isArray(payload.people) ? payload.people : [])
    .filter((person) => person && typeof person === "object" && clean(person.fullName))
    .map((person) => normalizePerson(person, clean(person.id)));
  const data = { familyName: clean(payload.familyName).slice(0, 160) || defaultName, people };
  normalizeRelationships(data);
  return data;
}

export const MEMBER_PROFILE_FIELDS = [
  "fullName", "gender", "birthDate", "deathDate", "marriageYear", "familyRole",
  "hometown", "currentResidence", "daughterInLawFather", "daughterInLawMother",
  "daughterHusbandName", "daughterMarriedAddress", "daughterChildrenCount", "address",
  "job", "educationLevel", "academicDegree", "academicRank", "academicTitle", "achievements",
  "photo", "galleryPhotos", "graveLocation", "graveAddress", "graveMapUrl", "graveNotes",
  "gravePhoto", "notes",
];

export function memberEditableIds(data, personId) {
  const identity = data.people.find((person) => person.id === personId);
  if (!identity) return new Set();
  const lineage = new Set([identity.id, ...cleanArray(identity.spouseIds)]);
  const editable = new Set(lineage);
  let changed = true;
  while (changed) {
    changed = false;
    data.people.forEach((person) => {
      if (!lineage.has(person.fatherId) && !lineage.has(person.motherId)) return;
      if (!lineage.has(person.id)) {
        lineage.add(person.id);
        changed = true;
      }
      editable.add(person.id);
      cleanArray(person.spouseIds).forEach((id) => editable.add(id));
    });
  }
  return editable;
}

export function memberChanges(existing, updated) {
  const changes = {};
  MEMBER_PROFILE_FIELDS.forEach((field) => {
    if (JSON.stringify(existing[field] ?? "") !== JSON.stringify(updated[field] ?? "")) changes[field] = updated[field];
  });
  return changes;
}

export function referencedPhotoIds(data) {
  const ids = new Set();
  const add = (url) => {
    const match = clean(url).match(/^\/api\/photos\/([^/?#]+)/);
    if (match) ids.add(match[1]);
  };
  (data.people || []).forEach((person) => {
    add(person.photo);
    add(person.gravePhoto);
    cleanArray(person.galleryPhotos).forEach(add);
  });
  return ids;
}

export function familyDiagnostics(data) {
  const findings = [];
  const seen = new Map();
  (data.people || []).forEach((person) => {
    if (!person.id) findings.push({ type: "missing-id", name: person.fullName });
    if (!person.fullName) findings.push({ type: "missing-name", id: person.id });
    if (seen.has(person.id)) findings.push({ type: "duplicate-id", id: person.id });
    seen.set(person.id, person.fullName);
  });
  return findings;
}
