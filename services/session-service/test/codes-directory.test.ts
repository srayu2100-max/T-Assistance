import type { Technician } from "@t-assistance/protocol";
import { describe, expect, it } from "vitest";
import { Directory } from "../src/directory.js";
import { formatCode, generateCode, hashCode, normalizeCode } from "../src/sessions/codes.js";

describe("codes", () => {
  it("generates 9 digits", () => {
    for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^\d{9}$/);
  });
  it("formats and normalises", () => {
    expect(formatCode("123456789")).toBe("123 456 789");
    expect(normalizeCode("123 456-789")).toBe("123456789");
    expect(normalizeCode("12345678")).toBeNull();
    expect(normalizeCode("abc456789")).toBeNull();
    expect(normalizeCode("1234567890")).toBeNull();
  });
  it("hashes deterministically without leaking the code", () => {
    expect(hashCode("123456789")).toBe(hashCode("123456789"));
    expect(hashCode("123456789")).not.toContain("123456789");
  });
});

const mk = (id: string, name: string, roles: Technician["roles"], teams: string[] = []): Technician => ({
  id, displayName: name, teams, roles, email: `${name.toLowerCase()}@x.test`,
});

describe("Directory", () => {
  it("finds technicians by name, email and team, never auditors", () => {
    const d = new Directory();
    d.upsert(mk("1", "Alice", ["technician"], ["helpdesk"]));
    d.upsert(mk("2", "Alicia", ["senior_technician"], ["infra"]));
    d.upsert(mk("3", "Alina", ["auditor"]));
    const r = d.search("ali");
    expect(r.users.map((u) => u.id).sort()).toEqual(["1", "2"]);
    expect(d.search("help").teams).toEqual(["helpdesk"]);
    expect(d.search("a").users).toEqual([]);
  });
  it("is bounded and evicts the oldest", () => {
    const d = new Directory(2);
    d.upsert(mk("1", "Aaa", ["technician"]));
    d.upsert(mk("2", "Bbb", ["technician"]));
    d.upsert(mk("3", "Ccc", ["technician"]));
    expect(d.get("1")).toBeUndefined();
    expect(d.get("3")).toBeDefined();
  });
});
