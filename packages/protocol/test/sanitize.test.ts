import { describe, expect, it } from "vitest";
import { redactCommand, sanitizeForDisplay, sanitizeForLog } from "../src/index.js";

const RLO = String.fromCharCode(0x202e);
const ESC = String.fromCharCode(0x1b);

describe("sanitizeForDisplay", () => {
  it("strips ANSI colour sequences", () => {
    expect(sanitizeForDisplay(`${ESC}[31mred${ESC}[0m`)).toBe("red");
  });
  it("strips OSC title sequences and carriage returns", () => {
    expect(sanitizeForDisplay(`a${ESC}]0;evil\x07b\rc`)).toBe("abc");
  });
  it("strips bidi override", () => {
    expect(sanitizeForDisplay(`exe${RLO}txt.`)).toBe("exetxt.");
  });
  it("keeps newlines and normal text, strips C1 and NUL", () => {
    expect(sanitizeForDisplay("a\nb\x00c\x85d")).toBe("a\nbcd");
  });
  it("caps length", () => {
    expect(sanitizeForDisplay("x".repeat(50), 10).length).toBe(10);
  });
});

describe("sanitizeForLog", () => {
  it("escapes ESC, CR, LF, and bidi as visible escapes", () => {
    const out = sanitizeForLog(`a${ESC}[31m\r\nb${RLO}`);
    expect(out).toBe("a\\u001b[31m\\u000d\\u000a" + "b\\u202e");
    expect(out).not.toMatch(/[\x00-\x1f]/);
  });
  it("caps length", () => {
    expect(sanitizeForLog("y".repeat(5000), 100).length).toBe(100);
  });
});

describe("redactCommand", () => {
  it("is a no-op on a plain command", () => {
    expect(redactCommand("ipconfig /all")).toBe("ipconfig /all");
  });
  it("redacts key=value secrets", () => {
    expect(redactCommand("curl x --data password=hunter2 y")).toBe("curl x --data [REDACTED] y");
    expect(redactCommand("set API_KEY: abc123")).not.toContain("abc123");
    expect(redactCommand("export token=zzz")).not.toContain("zzz");
  });
  it("redacts -p style passwords", () => {
    expect(redactCommand("mysql -u root -p s3cr3t db")).not.toContain("s3cr3t");
    expect(redactCommand("tool -password hunter2")).not.toContain("hunter2");
  });
  it("redacts ConvertTo-SecureString ... -AsPlainText", () => {
    expect(redactCommand("ConvertTo-SecureString 'x' -AsPlainText -Force")).not.toContain("'x'");
  });
  it("redacts Authorization headers", () => {
    const out = redactCommand('curl -H "Authorization: Bearer abc.def.ghi" https://x');
    expect(out).not.toContain("abc.def.ghi");
  });
  it("redacts user:pass@ in URLs but keeps host", () => {
    const out = redactCommand("git clone https://bob:pw123@example.com/r.git");
    expect(out).not.toContain("pw123");
    expect(out).not.toContain("bob");
    expect(out).toContain("example.com/r.git");
  });
  it("redacts the secret forms the first version missed (review L8)", () => {
    const cases: Array<[string, string]> = [
      ["curl -u admin:S3cret https://x", "S3cret"],
      ["curl --user admin:S3cret https://x", "S3cret"],
      ["curl --proxy-user=bob:S3cret https://x", "S3cret"],
      ["mysql -u root -pS3cret db", "S3cret"],
      ["mysqldump --single-transaction -pS3cret db", "S3cret"],
      ["net user bob P@ss123 /add", "P@ss123"],
      ["curl -H 'X-Auth: y' -H 'Authorization: Bearer abc.def' x", "abc.def"],
      ["echo Bearer abc.def.ghi | tool", "abc.def.ghi"],
      ['$env:DB_PASS = "S3cret value"', "S3cret"],
      ["$env:DB_PASS='S3cret'; run", "S3cret"],
    ];
    for (const [cmd, secret] of cases) expect(redactCommand(cmd), cmd).not.toContain(secret);
  });
  it("keeps harmless commands readable", () => {
    for (const c of ["net user bob /add", "net user", "ls -p", "curl -u root https://x", "find . -print", "mysql -u root db"]) expect(redactCommand(c), c).toBe(c);
  });
  it("truncates to 2000 chars", () => {
    expect(redactCommand("a".repeat(5000)).length).toBe(2000);
  });
});
