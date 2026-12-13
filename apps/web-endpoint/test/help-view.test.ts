// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { STRINGS } from "../src/help-i18n.js";
import { codeStep, fitLogo, foundCard, formatUntil, header, initials, problemCard } from "../src/help-view.js";
import { warnsOnDownload, type Found } from "../src/help-lookup.js";

const L = "k7Qx".padEnd(43, "A");
const REF = "3-" + "A".repeat(22);
const f: Found = { tenant: "AAAAAAAAAAAAAAAA", company: "Riverside Hotel", technicianName: "Somchai P.", technicianAccount: "somchai.p", link: L, expiresAt: "2026-12-14T08:15:00.000Z", timeZone: "Asia/Vientiane", logo: { src: `/help/logo/${REF}`, w: 360, h: 100 } };
const en = STRINGS.en;
const text = (e: Element) => (e.textContent ?? "").replace(/\s+/g, " ").trim();

describe("codeStep (screen 1)", () => {
  it("shows title, intro, label, Continue, note and footer in that order", () => {
    const c = codeStep(en);
    const t = text(c.root);
    const order = [en.title, en.intro, en.label, en.continue, en.note, en.footer].map((s) => t.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  it("the box has the placeholder 000 000 000, autocomplete off, numeric input, 11 characters", () => {
    const c = codeStep(en);
    expect(c.code.placeholder).toBe("000 000 000");
    expect(c.code.getAttribute("autocomplete")).toBe("off");
    expect(c.code.inputMode).toBe("numeric");
    expect(c.code.maxLength).toBe(11);
    expect(c.go.type).toBe("submit");
    expect(c.form.getAttribute("action")).toBeNull();
  });
  it("is built in Thai and Lao too", () => {
    expect(text(codeStep(STRINGS.th).root)).toContain("ดำเนินการต่อ");
    expect(text(codeStep(STRINGS.lo).root)).toContain("ສືບຕໍ່");
  });
});

describe("foundCard (screens 2 and 4)", () => {
  it("with a logo shows an <img> from /help/logo/<ref>, and the company name", () => {
    const c = foundCard(en, f, "mac", "code");
    const img = c.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(`/help/logo/${REF}`);
    expect(img.getAttribute("src")).toMatch(/^\/help\/logo\/\d{1,4}-[A-Za-z0-9_-]{22}$/);
    expect(Number(img.getAttribute("width"))).toBeLessThanOrEqual(180);
    expect(Number(img.getAttribute("height"))).toBeLessThanOrEqual(72);
    expect(text(c.querySelector("#company")!)).toBe("Riverside Hotel");
  });
  it("a logo that fails to load is removed, so the name stays and no broken box shows", () => {
    const c = foundCard(en, f, "mac", "code");
    c.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(c.querySelector("img")).toBeNull();
    expect(text(c.querySelector("#company")!)).toBe("Riverside Hotel");
  });
  it("without a logo there is no <img> and no empty box; the name is shown", () => {
    const { logo: _l, ...noLogo } = f;
    const c = foundCard(en, noLogo, "mac", "code");
    expect(c.querySelector("img")).toBeNull();
    expect(c.querySelector("#band")!.children).toHaveLength(1);
    expect(text(c.querySelector("#band")!)).toBe("Riverside Hotel");
  });
  it("the technician box: initials, label, name, account and company", () => {
    const c = foundCard(en, f, "win", "code");
    expect(text(c.querySelector("#avatar")!)).toBe("SP");
    expect(text(c.querySelector("#who")!)).toContain("Your technician");
    expect(text(c.querySelector("#techName")!)).toBe("Somchai P.");
    expect(text(c.querySelector("#techLine")!)).toBe("somchai.p · IT, Riverside Hotel");
    const { technicianAccount: _a, ...noAcct } = f;
    expect(text(foundCard(en, noAcct, "win", "code").querySelector("#techLine")!)).toBe("IT, Riverside Hotel");
  });
  it("phone: no download anchor, the phonePage (code) or phoneMail (link) note", () => {
    const code = foundCard(en, f, "phone", "code");
    expect(code.querySelectorAll('a[href*="/d/"]')).toHaveLength(0);
    expect(code.querySelector("#dlMain")).toBeNull();
    expect(text(code.querySelector("#phoneNote")!)).toBe(en.phonePage);
    const link = foundCard(en, f, "phone", "link");
    expect(link.querySelectorAll('a[href*="/d/"]')).toHaveLength(0);
    expect(text(link.querySelector("#phoneNote")!)).toBe(en.phoneMail);
  });
  it("other (Linux): the note plus two small links, no primary button", () => {
    const c = foundCard(en, f, "other", "code");
    expect(c.querySelector("#dlMain")).toBeNull();
    expect(text(c.querySelector("#phoneNote")!)).toBe(en.phonePage);
    expect(c.querySelector("#dlMac")!.getAttribute("href")).toBe(`/d/${L}/mac`);
    expect(c.querySelector("#dlWin")!.getAttribute("href")).toBe(`/d/${L}/win`);
    expect(text(c.querySelector("#dlMac")!)).toBe("Download for Mac");
  });
  it("mac: exactly one primary anchor /d/<L>/mac and a 'Windows instead' anchor /d/<L>/win", () => {
    const c = foundCard(en, f, "mac", "code");
    const primary = c.querySelectorAll("a.btn.primary");
    expect(primary).toHaveLength(1);
    expect(primary[0]!.getAttribute("href")).toBe(`/d/${L}/mac`);
    expect(text(primary[0]!)).toBe("Download support app");
    expect(c.querySelectorAll('a[href*="/d/"]')).toHaveLength(2);
    const other = c.querySelector("#dlOther")!;
    expect(other.getAttribute("href")).toBe(`/d/${L}/win`);
    expect(text(other)).toBe("Windows instead");
    expect(text(c.querySelector("#dlSmall")!)).toBe("For Mac (Apple and Intel) · Windows instead");
    expect(text(c.querySelector("#steps")!)).toContain("Open Anyway");
    expect(text(c.querySelector("#steps")!)).not.toContain("Run anyway");
  });
  it("the Keep hint: one line under the button, only on Windows and only when the page asks for it (Chrome or Edge)", () => {
    const w = foundCard(en, f, "win", "link", { keepHint: true });
    expect(text(w.querySelector("#keepHint")!)).toBe("If your browser warns about the file, choose Keep.");
    expect(w.querySelector("#dl")!.children[1]!.id).toBe("keepHint");
    expect(foundCard(en, f, "win", "link").querySelector("#keepHint")).toBeNull();
    expect(foundCard(en, f, "mac", "link", { keepHint: true }).querySelector("#keepHint")).toBeNull();
    expect(foundCard(en, f, "phone", "link", { keepHint: true }).querySelector("#keepHint")).toBeNull();
    expect(warnsOnDownload("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0")).toBe(true);
    expect(warnsOnDownload("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0")).toBe(false);
    expect(warnsOnDownload("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 OPR/105.0")).toBe(false);
  });
  it("win: the reverse, 'For Windows · Mac instead'", () => {
    const c = foundCard(en, f, "win", "link");
    expect(c.querySelector("a.btn.primary")!.getAttribute("href")).toBe(`/d/${L}/win`);
    expect(text(c.querySelector("#dlSmall")!)).toBe("For Windows · Mac instead");
    expect(c.querySelector("#dlOther")!.getAttribute("href")).toBe(`/d/${L}/mac`);
    expect(c.querySelectorAll("#steps li")).toHaveLength(3);
    expect(text(c.querySelector("#steps")!)).toContain("Run anyway");
  });
  it("three numbered steps on every system; both first-time hints on a phone", () => {
    for (const os of ["mac", "win", "phone", "other"] as const) expect(foundCard(en, f, os, "code").querySelectorAll("ol#steps > li")).toHaveLength(3);
    const t = text(foundCard(en, f, "phone", "code").querySelector("#steps")!);
    expect(t).toContain("Open Anyway"); expect(t).toContain("Run anyway");
  });
  it("the browser-share link is offered in code mode only, and only with a handler", () => {
    let n = 0;
    const code = foundCard(en, f, "mac", "code", { onShare: () => n++ });
    code.querySelector<HTMLButtonElement>("#browserShare")!.click();
    expect(n).toBe(1);
    expect(foundCard(en, f, "mac", "link", { onShare: () => n++ }).querySelector("#browserShare")).toBeNull();
    expect(foundCard(en, f, "mac", "code").querySelector("#browserShare")).toBeNull();
  });
  it("the until line uses the company's time zone, with a UTC fallback", () => {
    expect(text(foundCard(en, f, "mac", "code").querySelector("#until")!)).toBe("Link valid until 15:15 (Asia/Vientiane). You can end the session at any time.");
    const none = { ...f }; delete none.timeZone;
    expect(text(foundCard(en, none, "mac", "code").querySelector("#until")!)).toContain("08:15 (UTC)");
    expect(text(foundCard(en, { ...f, timeZone: "Not/AZone" }, "mac", "code").querySelector("#until")!)).toContain("08:15 (UTC)");
    expect(formatUntil("2026-12-14T17:30:00Z", "America/New_York")).toEqual({ time: "12:30", zone: "America/New_York" });
    expect(formatUntil("2026-12-14T23:59:00Z", "Asia/Vientiane").time).toBe("06:59");
    expect(formatUntil("2026-12-14T17:00:00Z", "Asia/Vientiane").time).toBe("00:00");   // h23: never 24:00
    expect(formatUntil("garbage", undefined)).toEqual({ time: "--:--", zone: "UTC" });
  });
  it("a display name or company with <b> is shown as text", () => {
    const c = foundCard(en, { ...f, technicianName: "<b>Evil</b> <img src=x onerror=alert(1)>", company: "<i>Hotel</i>", technicianAccount: "<u>a</u>" }, "mac", "code");
    expect(c.querySelector("b, i, u")).toBeNull();
    expect(c.querySelectorAll("img")).toHaveLength(1);   // only the logo
    expect(text(c.querySelector("#techName")!)).toBe("<b>Evil</b> <img src=x onerror=alert(1)>");
    expect(text(c.querySelector("#company")!)).toBe("<i>Hotel</i>");
  });
  it("sets no style attribute anywhere (the page has a strict CSP)", () => {
    for (const os of ["mac", "phone"] as const) {
      const c = foundCard(en, f, os, "code", { onShare: () => {} });
      expect(c.querySelectorAll("[style]")).toHaveLength(0);
    }
    const cs = codeStep(en); expect(cs.root.querySelectorAll("[style]")).toHaveLength(0);
    expect(header(en, { lang: "en", onLang: () => {}, showReset: true, onReset: () => {} }).querySelectorAll("[style]")).toHaveLength(0);
  });
  it("is built in Thai and Lao", () => {
    expect(text(foundCard(STRINGS.th, f, "mac", "code"))).toContain("ดาวน์โหลดแอปช่วยเหลือ");
    expect(text(foundCard(STRINGS.lo, f, "mac", "code"))).toContain("ດາວໂຫຼດແອັບຊ່ວຍເຫຼືອ");
    expect(text(foundCard(STRINGS.th, f, "mac", "code").querySelector("#techLine")!)).toBe("somchai.p · ฝ่ายไอที, Riverside Hotel");
  });
});

describe("header, initials, fitLogo, problemCard", () => {
  it("the pill has EN / ไทย / ລາວ and marks the current one; 'Use a different code' only when asked", () => {
    const picked: string[] = []; let reset = 0;
    const h = header(en, { lang: "th", onLang: (l) => picked.push(l), showReset: true, onReset: () => reset++ });
    const labels = [...h.querySelectorAll(".pill-btn")].map((b) => text(b));
    expect(labels).toEqual(["EN", "ไทย", "ລາວ"]);
    expect([...h.querySelectorAll(".pill-btn")].map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
    (h.querySelectorAll(".pill-btn")[2] as HTMLButtonElement).click();
    expect(picked).toEqual(["lo"]);
    h.querySelector<HTMLButtonElement>("#otherCode")!.click();
    expect(reset).toBe(1);
    expect(text(h.querySelector(".mark")!)).toBe("IT Support");
    expect(header(en, { lang: "en", onLang: () => {} }).querySelector("#otherCode")).toBeNull();
  });
  it("initials: two letters for Latin names, the first grapheme otherwise", () => {
    expect(initials("Somchai P.")).toBe("SP");
    expect(initials("somchai")).toBe("SO");
    expect(initials("Anna Maria Technician")).toBe("AM");
    expect(initials("สมชาย ใจดี")).toBe("ส");
    expect(initials("ສົມໄຊ")).toBe("ສົ");   // the first grapheme: the consonant with its vowel mark
    expect(initials("  ")).toBe("?");
  });
  it("fitLogo scales into 180 x 72 and never enlarges", () => {
    expect(fitLogo(360, 100)).toEqual({ w: 180, h: 50 });
    expect(fitLogo(100, 200)).toEqual({ w: 36, h: 72 });
    expect(fitLogo(60, 20)).toEqual({ w: 60, h: 20 });
  });
  it("problemCard shows the text as text", () => {
    expect(text(problemCard("<b>x</b>"))).toBe("<b>x</b>");
  });
});
