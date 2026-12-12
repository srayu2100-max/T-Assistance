import { sanitizeForDisplay } from "./sanitize.js";

/**
 * The e-mail invitation for an attended session (docs/design/v2-complete.md D16). One template, shared by Talio's
 * function (which mails it) and the page (which copies it), so both produce the same text. Pure: no I/O, no clock,
 * no locale lookups (the expiry is formatted by hand from Intl parts so it is the same on every machine).
 *
 * Nothing in the text grants access: the code only lets the employee join. The join link carries the tenant but
 * never the code, so a forwarded link alone does nothing.
 */

export type InviteLang = "en" | "th";

export interface InviteInput {
  /** Language of the technician's page; the English text always follows. */
  lang: InviteLang;
  /** From the sign-in record, never typed. */
  technicianName: string;
  /** The immutable account name (Talio username). */
  technicianAccount: string;
  company: string;
  /** The 9-digit join code, digits only. */
  code: string;
  /** ISO 8601 expiry of the code. */
  expiresAt: string;
  /** IANA time zone of the company, for the expiry line. */
  timeZone: string;
  /** `https://<talio>/help.html#t=<tenant>`; must not contain the code. */
  joinUrl: string;
  /** Talio's own Downloads page (`releases.latest`). Always shown. */
  downloadsUrl: string;
  /** The `agent_download_url` setting (Q6); shown when present. */
  agentDownloadUrl?: string | null;
}

export class InviteTextError extends Error {}

/** `123456789` becomes `123 456 789`. Throws unless the input is exactly nine digits. */
export function groupCode(code: string): string {
  if (!/^\d{9}$/.test(code)) throw new InviteTextError("code must be 9 digits");
  return `${code.slice(0, 3)} ${code.slice(3, 6)} ${code.slice(6)}`;
}

/** `2026-12-12 14:30 (Asia/Bangkok)`; never throws: an unknown zone falls back to UTC and says so. */
export function formatInviteExpiry(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new InviteTextError("bad expiry time");
  const fmt = (tz: string) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
  };
  try {
    return `${fmt(timeZone)} (${sanitizeForDisplay(timeZone, 64)})`;
  } catch {
    return `${fmt("UTC")} (UTC)`;
  }
}

function safeUrl(u: string, field: string, code: string): string {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    throw new InviteTextError(`${field} is not a URL`);
  }
  if (url.protocol !== "https:") throw new InviteTextError(`${field} must be https`);
  if (/[\s<>"]/.test(u) || u.length > 500) throw new InviteTextError(`${field} is not acceptable`);
  if (u.includes(code)) throw new InviteTextError(`${field} must not contain the code`);
  return url.toString();
}

interface Strings {
  subject: (company: string) => string;
  intro: (name: string, account: string, company: string) => string;
  codeLabel: string;
  expiresLabel: string;
  stepsTitle: string;
  steps: [string, string, string];
  joinLabel: string;
  downloadsLabel: string;
  agentLabel: string;
  safety: string;
}

const STRINGS: Record<InviteLang, Strings> = {
  en: {
    subject: (company) => `IT support: your help code (${company})`,
    intro: (name, account, company) =>
      `${name} (${account}, ${company}) from IT would like to help you with your computer.`,
    codeLabel: "Your help code",
    expiresLabel: "Valid until",
    stepsTitle: "What to do:",
    steps: [
      "1. Open the join link below, or start the T-Assistance Agent on your computer.",
      "2. Type the help code above when it asks for it.",
      "3. Check that the name on the screen is the person who contacted you, and decide what they may do.",
    ],
    joinLabel: "Join link (you still type the code)",
    downloadsLabel: "Download the T-Assistance Agent (company downloads page)",
    agentLabel: "Other download location",
    safety:
      "IT will never ask you to install other remote tools. You decide what the technician may do, and you check the security code they read to you. If you did not expect this, do not continue and call IT.",
  },
  th: {
    subject: (company) => `IT Support: รหัสขอความช่วยเหลือของคุณ (${company})`,
    intro: (name, account, company) =>
      `${name} (${account}, ${company}) จากฝ่ายไอทีต้องการช่วยแก้ปัญหาคอมพิวเตอร์ของคุณ`,
    codeLabel: "รหัสขอความช่วยเหลือของคุณ",
    expiresLabel: "ใช้ได้ถึง",
    stepsTitle: "สิ่งที่ต้องทำ:",
    steps: [
      "1. เปิดลิงก์เข้าร่วมด้านล่าง หรือเปิดโปรแกรม T-Assistance Agent บนคอมพิวเตอร์ของคุณ",
      "2. พิมพ์รหัสด้านบนเมื่อระบบถาม",
      "3. ตรวจสอบว่าชื่อที่แสดงบนหน้าจอเป็นบุคคลที่ติดต่อคุณจริง แล้วเลือกว่าจะอนุญาตให้ทำอะไรได้บ้าง",
    ],
    joinLabel: "ลิงก์เข้าร่วม (คุณยังต้องพิมพ์รหัสเอง)",
    downloadsLabel: "ดาวน์โหลด T-Assistance Agent (หน้าดาวน์โหลดของบริษัท)",
    agentLabel: "แหล่งดาวน์โหลดอื่น",
    safety:
      "ฝ่ายไอทีจะไม่ขอให้คุณติดตั้งโปรแกรมควบคุมระยะไกลอื่น คุณเป็นผู้กำหนดว่าช่างเทคนิคทำอะไรได้บ้าง และคุณต้องตรวจสอบรหัสความปลอดภัยที่เขาอ่านให้คุณฟัง หากคุณไม่ได้คาดว่าจะมีการติดต่อนี้ อย่าดำเนินการต่อและโทรหาฝ่ายไอที",
  },
};

function one(lang: InviteLang, f: { name: string; account: string; company: string; code: string; expiry: string; join: string; downloads: string; agent: string | null }): string {
  const s = STRINGS[lang];
  const lines = [
    s.intro(f.name, f.account, f.company),
    "",
    `${s.codeLabel}: ${f.code}`,
    `${s.expiresLabel}: ${f.expiry}`,
    "",
    s.stepsTitle,
    ...s.steps,
    "",
    `${s.joinLabel}:`,
    f.join,
    "",
    `${s.downloadsLabel}:`,
    f.downloads,
  ];
  if (f.agent) lines.push("", `${s.agentLabel}:`, f.agent);
  lines.push("", s.safety);
  return lines.join("\n");
}

/** Every value is sanitised and the URLs are checked, so a technician's name can never break out of the text. */
export function buildInviteText(input: InviteInput): { subject: string; text: string } {
  const code = input.code;
  const grouped = groupCode(code);
  const clean = (v: string, max: number): string => sanitizeForDisplay(v, max).replace(/\s+/g, " ").trim();
  const f = {
    name: clean(input.technicianName, 100),
    account: clean(input.technicianAccount, 100),
    company: clean(input.company, 100),
    code: grouped,
    expiry: formatInviteExpiry(input.expiresAt, input.timeZone),
    join: safeUrl(input.joinUrl, "joinUrl", code),
    downloads: safeUrl(input.downloadsUrl, "downloadsUrl", code),
    agent: input.agentDownloadUrl ? safeUrl(input.agentDownloadUrl, "agentDownloadUrl", code) : null,
  };
  if (!f.name || !f.account || !f.company) throw new InviteTextError("technician name, account and company are required");
  const langs: InviteLang[] = input.lang === "th" ? ["th", "en"] : ["en"];
  const subject = langs.map((l) => STRINGS[l].subject(f.company)).join(" / ").slice(0, 200);
  const text = langs.map((l) => one(l, f)).join("\n\n----------------------------------------\n\n");
  return { subject, text };
}
