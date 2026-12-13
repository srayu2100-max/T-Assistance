import { sanitizeForDisplay } from "./sanitize.js";

/**
 * The e-mail invitation for an attended session (docs/design/v2-complete.md D16, owner decision in section ME).
 * One template, shared by Talio's function (which mails it) and the page (which copies it), so both produce the same
 * text. Pure: no I/O, no clock, no locale lookups.
 *
 * SHORT on purpose (docs/design/v2-ways-to-help.md section 5): the code, ONE button line and 3 steps. The button is the
 * only link: `HELP_URL`, a page on the Talio host that asks for the code and offers the download. The text lists no
 * download links and carries no company key. Nothing in the text grants access: the code only lets the employee join.
 */

/** The only host the join link may use (a subdomain of it is accepted). */
export const INVITE_HOST = "talioenterprisesuite.cloud";
/** The one link in the code e-mail: the short help page. The code is typed there; it is never part of an address. */
export const HELP_URL = `https://${INVITE_HOST}/help`;
/** @deprecated No text lists download links any more (one "Download support app" button). Kept for the Downloads page only. */
export const INVITE_DOWNLOADS = {
  windows: `https://${INVITE_HOST}/download/agent-windows`,
  mac: `https://${INVITE_HOST}/download/agent-mac`,
  macIntel: `https://${INVITE_HOST}/download/agent-mac-intel`,
} as const;

/** `lo` is Lao; `la` is accepted as the same language (Talio's page code). The English text always follows th and lo. */
export type InviteLang = "en" | "th" | "lo" | "la";

export interface InviteInput {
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
}

export class InviteTextError extends Error {}

/** `123456789` becomes `123 456 789`. Throws unless the input is exactly nine digits. */
export function groupCode(code: string): string {
  if (!/^\d{9}$/.test(code)) throw new InviteTextError("code must be 9 digits");
  return `${code.slice(0, 3)} ${code.slice(3, 6)} ${code.slice(6)}`;
}

/** `2026-12-12 14:30 (Asia/Bangkok)`; never throws on the zone: an unknown zone falls back to UTC and says so. */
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

interface Strings {
  subject: (company: string) => string;
  intro: (name: string, account: string, company: string) => string;
  codeLabel: string;
  expiresLabel: string;
  /** Button label in Talio's mail frame: 2-40 chars, no colon. */
  button: string;
  step1: string;
  step2: string;
  step3: string;
  safety: string;
}

const STRINGS: Record<"en" | "th" | "lo", Strings> = {
  en: {
    subject: (company) => `IT support: your help code (${company})`,
    intro: (name, account, company) => `${name} (${account}, ${company}) from IT would like to help you with your computer.`,
    codeLabel: "Your help code",
    expiresLabel: "Valid until",
    button: "Download support app",
    step1: "1. Click Download support app and type your help code.",
    step2: "2. Open the downloaded file. First time only: Windows, More info › Run anyway. Mac, System Settings › Privacy & Security › Open Anyway.",
    step3: "3. Check the technician's name, then type the security code they read to you.",
    safety: "IT will never ask you to install other remote tools. If you did not expect this, do not continue and call IT.",
  },
  th: {
    subject: (company) => `IT Support: รหัสขอความช่วยเหลือของคุณ (${company})`,
    intro: (name, account, company) => `${name} (${account}, ${company}) จากฝ่ายไอทีต้องการช่วยแก้ปัญหาคอมพิวเตอร์ของคุณ`,
    codeLabel: "รหัสขอความช่วยเหลือของคุณ",
    expiresLabel: "ใช้ได้ถึง",
    button: "ดาวน์โหลดแอปช่วยเหลือ",
    step1: "1. กด ดาวน์โหลดแอปช่วยเหลือ แล้วพิมพ์รหัสขอความช่วยเหลือ",
    step2: "2. เปิดไฟล์ที่ดาวน์โหลด เฉพาะครั้งแรก: Windows กด More info › Run anyway, Mac เปิด System Settings › Privacy & Security › Open Anyway",
    step3: "3. ตรวจสอบชื่อช่างเทคนิค แล้วพิมพ์รหัสความปลอดภัยที่เขาอ่านให้คุณฟัง",
    safety: "ฝ่ายไอทีจะไม่ขอให้คุณติดตั้งโปรแกรมควบคุมระยะไกลอื่น หากคุณไม่ได้คาดว่าจะมีการติดต่อนี้ อย่าดำเนินการต่อและโทรหาฝ่ายไอที",
  },
  lo: {
    subject: (company) => `IT Support: ລະຫັດຂໍຄວາມຊ່ວຍເຫຼືອຂອງທ່ານ (${company})`,
    intro: (name, account, company) => `${name} (${account}, ${company}) ຈາກຝ່າຍໄອທີ ຕ້ອງການຊ່ວຍແກ້ໄຂບັນຫາຄອມພິວເຕີຂອງທ່ານ`,
    codeLabel: "ລະຫັດຂໍຄວາມຊ່ວຍເຫຼືອຂອງທ່ານ",
    expiresLabel: "ໃຊ້ໄດ້ເຖິງ",
    button: "ດາວໂຫຼດແອັບຊ່ວຍເຫຼືອ",
    step1: "1. ກົດ ດາວໂຫຼດແອັບຊ່ວຍເຫຼືອ ແລ້ວພິມລະຫັດຂໍຄວາມຊ່ວຍເຫຼືອ",
    step2: "2. ເປີດໄຟລ໌ທີ່ດາວໂຫຼດ ສະເພາະຄັ້ງທຳອິດ: Windows ກົດ More info › Run anyway, Mac ເປີດ System Settings › Privacy & Security › Open Anyway",
    step3: "3. ກວດຊື່ຊ່າງເທັກນິກ ແລ້ວພິມລະຫັດຄວາມປອດໄພທີ່ເຂົາອ່ານໃຫ້ທ່ານຟັງ",
    safety: "ຝ່າຍໄອທີຈະບໍ່ຂໍໃຫ້ທ່ານຕິດຕັ້ງໂປຣແກຣມຄວບຄຸມທາງໄກອື່ນ. ຖ້າທ່ານບໍ່ໄດ້ຄາດວ່າຈະມີການຕິດຕໍ່ນີ້ ຢ່າດຳເນີນການຕໍ່ ແລະ ໂທຫາຝ່າຍໄອທີ",
  },
};

function one(s: Strings, f: { name: string; account: string; company: string; code: string; expiry: string }): string {
  // Every item is its own paragraph (blank line between), so Talio's mail frame shows the code in its large box and the
  // button line as the one button. The only URL is HELP_URL.
  return [
    s.intro(f.name, f.account, f.company),
    `${s.codeLabel}: ${f.code}`,
    `${s.expiresLabel}: ${f.expiry}`,
    `${s.button}: ${HELP_URL}`,
    [s.step1, s.step2, s.step3].join("\n"),
    s.safety,
  ].join("\n\n");
}

/** Every value is sanitised, so a technician's name can never break out of the text. */
export function buildInviteText(input: InviteInput): { subject: string; text: string } {
  const grouped = groupCode(input.code);
  const clean = (v: string, max: number): string => sanitizeForDisplay(v, max).replace(/\s+/g, " ").trim();
  const f = {
    name: clean(input.technicianName, 100),
    account: clean(input.technicianAccount, 100),
    company: clean(input.company, 100),
    code: grouped,
    expiry: formatInviteExpiry(input.expiresAt, input.timeZone),
  };
  if (!f.name || !f.account || !f.company) throw new InviteTextError("technician name, account and company are required");
  const first = input.lang === "la" ? "lo" : input.lang;
  const langs: Array<"en" | "th" | "lo"> = first === "en" ? ["en"] : [first, "en"];
  const subject = langs.map((l) => STRINGS[l].subject(f.company)).join(" / ").slice(0, 200);
  const text = langs.map((l) => one(STRINGS[l], f)).join("\n\n----------------------------------------\n\n");
  return { subject, text };
}
