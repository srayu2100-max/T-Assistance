import { sanitizeForDisplay } from "./sanitize.js";

/**
 * The e-mail invitation for an attended session (docs/design/v2-complete.md D16, owner decision in section ME).
 * One template, shared by Talio's function (which mails it) and the page (which copies it), so both produce the same
 * text. Pure: no I/O, no clock, no locale lookups.
 *
 * SHORT on purpose: the code and the join link, then 4 install steps. Download links are Talio's own
 * (`talioenterprisesuite.cloud/download/...`), never GitHub, and the join link must be on the Talio host too.
 * Nothing in the text grants access: the code only lets the employee join. The join link carries the tenant but never
 * the code, so a forwarded link alone does nothing.
 */

/** The only host the join link may use (a subdomain of it is accepted). */
export const INVITE_HOST = "talioenterprisesuite.cloud";
/** The download links in every invitation. Fixed here, never taken from a setting. */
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
  /** `https://talioenterprisesuite.cloud/help.html#t=<tenant>`; must be on the Talio host and must not contain the code. */
  joinUrl: string;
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

function decodeAll(v: string): string {
  let cur = v;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      cur = next;
    } catch {
      break;
    }
  }
  return cur;
}

/** True when the code appears in the text as nine digits, grouped, or split by common separators or URL escapes. */
function containsCode(text: string, code: string): boolean {
  const decoded = decodeAll(text);
  const joined = decoded.replace(/(?<=\d)[\s\-._+/,:;](?=\d)/g, "");
  return joined.includes(code) || decoded.includes(code);
}

/** The join link: https, on the Talio host, no credentials or port, no code in any form. */
function safeJoinUrl(u: string, code: string): string {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    throw new InviteTextError("joinUrl is not a URL");
  }
  if (url.protocol !== "https:") throw new InviteTextError("joinUrl must be https");
  if (/[\s<>"]/.test(u) || u.length > 500) throw new InviteTextError("joinUrl is not acceptable");
  if (url.username || url.password || url.port) throw new InviteTextError("joinUrl is not acceptable");
  const host = url.hostname.toLowerCase();
  if (host !== INVITE_HOST && !host.endsWith(`.${INVITE_HOST}`)) throw new InviteTextError("joinUrl must be on the Talio site");
  if (containsCode(u, code)) throw new InviteTextError("joinUrl must not contain the code");
  return url.toString();
}

interface Strings {
  subject: (company: string) => string;
  intro: (name: string, account: string, company: string) => string;
  codeLabel: string;
  expiresLabel: string;
  /** Button label in Talio's mail frame: 2-40 chars, no colon. */
  joinButton: string;
  stepsTitle: string;
  step1: string;
  step2: string;
  step3: string;
  step4: string;
  safety: string;
}

const STRINGS: Record<"en" | "th" | "lo", Strings> = {
  en: {
    subject: (company) => `IT support: your help code (${company})`,
    intro: (name, account, company) => `${name} (${account}, ${company}) from IT would like to help you with your computer.`,
    codeLabel: "Your help code",
    expiresLabel: "Valid until",
    joinButton: "Join and type the code",
    stepsTitle: "How to join:",
    step1: "1. Download T-Assistance Agent:",
    step2: "2. Install it and open it.",
    step3: "3. Open the join link above and type the help code.",
    step4: "4. Check the technician's name on the screen before you allow anything.",
    safety: "IT will never ask you to install other remote tools. If you did not expect this, do not continue and call IT.",
  },
  th: {
    subject: (company) => `IT Support: รหัสขอความช่วยเหลือของคุณ (${company})`,
    intro: (name, account, company) => `${name} (${account}, ${company}) จากฝ่ายไอทีต้องการช่วยแก้ปัญหาคอมพิวเตอร์ของคุณ`,
    codeLabel: "รหัสขอความช่วยเหลือของคุณ",
    expiresLabel: "ใช้ได้ถึง",
    joinButton: "เข้าร่วมแล้วพิมพ์รหัส",
    stepsTitle: "วิธีเข้าร่วม:",
    step1: "1. ดาวน์โหลด T-Assistance Agent:",
    step2: "2. ติดตั้งและเปิดโปรแกรม",
    step3: "3. เปิดลิงก์เข้าร่วมด้านบน แล้วพิมพ์รหัส",
    step4: "4. ตรวจสอบชื่อช่างเทคนิคบนหน้าจอก่อนอนุญาตสิ่งใด",
    safety: "ฝ่ายไอทีจะไม่ขอให้คุณติดตั้งโปรแกรมควบคุมระยะไกลอื่น หากคุณไม่ได้คาดว่าจะมีการติดต่อนี้ อย่าดำเนินการต่อและโทรหาฝ่ายไอที",
  },
  lo: {
    subject: (company) => `IT Support: ລະຫັດຂໍຄວາມຊ່ວຍເຫຼືອຂອງທ່ານ (${company})`,
    intro: (name, account, company) => `${name} (${account}, ${company}) ຈາກຝ່າຍໄອທີ ຕ້ອງການຊ່ວຍແກ້ໄຂບັນຫາຄອມພິວເຕີຂອງທ່ານ`,
    codeLabel: "ລະຫັດຂໍຄວາມຊ່ວຍເຫຼືອຂອງທ່ານ",
    expiresLabel: "ໃຊ້ໄດ້ເຖິງ",
    joinButton: "ເຂົ້າຮ່ວມ ແລ້ວພິມລະຫັດ",
    stepsTitle: "ວິທີເຂົ້າຮ່ວມ:",
    step1: "1. ດາວໂຫຼດ T-Assistance Agent:",
    step2: "2. ຕິດຕັ້ງ ແລ້ວເປີດໂປຣແກຣມ",
    step3: "3. ເປີດລິ້ງເຂົ້າຮ່ວມຂ້າງເທິງ ແລ້ວພິມລະຫັດ",
    step4: "4. ກວດຊື່ຊ່າງເທັກນິກໃນໜ້າຈໍ ກ່ອນອະນຸຍາດສິ່ງໃດ",
    safety: "ຝ່າຍໄອທີຈະບໍ່ຂໍໃຫ້ທ່ານຕິດຕັ້ງໂປຣແກຣມຄວບຄຸມທາງໄກອື່ນ. ຖ້າທ່ານບໍ່ໄດ້ຄາດວ່າຈະມີການຕິດຕໍ່ນີ້ ຢ່າດຳເນີນການຕໍ່ ແລະ ໂທຫາຝ່າຍໄອທີ",
  },
};

function one(
  s: Strings,
  f: { name: string; account: string; company: string; code: string; expiry: string; join: string },
): string {
  // Every item is its own paragraph (blank line between), so Talio's mail frame shows the join line as a button.
  return [
    s.intro(f.name, f.account, f.company),
    `${s.codeLabel}: ${f.code}`,
    `${s.expiresLabel}: ${f.expiry}`,
    `${s.joinButton}: ${f.join}`,
    [
      s.stepsTitle,
      s.step1,
      `   Windows: ${INVITE_DOWNLOADS.windows}`,
      `   Mac (Apple): ${INVITE_DOWNLOADS.mac}`,
      `   Mac (Intel): ${INVITE_DOWNLOADS.macIntel}`,
      s.step2,
      s.step3,
      s.step4,
    ].join("\n"),
    s.safety,
  ].join("\n\n");
}

/** Every value is sanitised and the join link is checked, so a technician's name can never break out of the text. */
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
    join: safeJoinUrl(input.joinUrl, code),
  };
  if (!f.name || !f.account || !f.company) throw new InviteTextError("technician name, account and company are required");
  const first = input.lang === "la" ? "lo" : input.lang;
  const langs: Array<"en" | "th" | "lo"> = first === "en" ? ["en"] : [first, "en"];
  const subject = langs.map((l) => STRINGS[l].subject(f.company)).join(" / ").slice(0, 200);
  const text = langs.map((l) => one(STRINGS[l], f)).join("\n\n----------------------------------------\n\n");
  return { subject, text };
}
