import { sanitizeForDisplay } from "./sanitize.js";
import { LINK_RE } from "./download.js";
import { LIMITS } from "./limits.js";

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
/** The "Valid for" choices of the Help code created dialog, in minutes (design help-redesign.md M2). The code never lives longer than 15 minutes. */
export const CODE_VALID_MINUTES = [5, 10, 15] as const;
/**
 * The copyable link that carries the code (owner decision, design D-H9): `https://<INVITE_HOST>/help?c=<9 digits>`. It is copied, never mailed. The page
 * fills its box from it, removes `?c=` from the address at once and never submits by itself. Throws unless `code` is exactly nine digits.
 */
export function helpCodeUrl(code: string): string {
  if (!/^\d{9}$/.test(code)) throw new InviteTextError("code must be 9 digits");
  return `${HELP_URL}?c=${code}`;
}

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

// ---------------------------------------------------------------------------------------------------------------------------
// The link-only e-mail (docs/design/help-redesign.md D-H8 and section 5): the hotel's logo (added by the mail frame), one
// sentence, ONE button (a one-time /d/<L> link) and one closing paragraph. There is no help code in it.

export interface LinkTextInput {
  lang: InviteLang;
  /** From the sign-in record, never typed. */
  technicianName: string;
  company: string;
  /** The one-time link token `L` (43 characters, base64url). */
  link: string;
  /** The link's lifetime in minutes (15 to 240; 60 by default). */
  ttlMin: number;
}

interface LinkStrings {
  subject: (company: string) => string;
  heading: string;
  sentence: (name: string, company: string) => string;
  /** Button label in Talio's mail frame: 2-40 chars, no colon. */
  button: string;
  closing: (minutes: number) => string;
}

const LINK_STRINGS: Record<"en" | "th" | "lo", LinkStrings> = {
  en: {
    subject: (company) => `IT support: start a support session (${company})`,
    heading: "Start a support session",
    sentence: (name, company) => `${name} from IT at ${company} would like to start a support session with you. Click the button and open the file. It connects by itself.`,
    button: "Start support session",
    closing: (m) => `The session is encrypted. The technician sees your screen only after you allow it, and you can end the session at any time. The link works once, for ${m} minutes. If you did not expect this e-mail, do not continue and call IT.`,
  },
  th: {
    subject: (company) => `IT Support: เริ่มการช่วยเหลือระยะไกล (${company})`,
    heading: "เริ่มการช่วยเหลือระยะไกล",
    sentence: (name, company) => `${name} จากฝ่ายไอทีของ ${company} ต้องการเริ่มการช่วยเหลือระยะไกลกับคุณ กดปุ่มแล้วเปิดไฟล์ แอปจะเชื่อมต่อเอง`,
    button: "เริ่มการช่วยเหลือ",
    closing: (m) => `การช่วยเหลือนี้ถูกเข้ารหัส ช่างเทคนิคจะเห็นหน้าจอของคุณหลังจากคุณอนุญาตเท่านั้น และคุณจบการช่วยเหลือได้ทุกเมื่อ ลิงก์ใช้ได้ครั้งเดียว ภายใน ${m} นาที หากคุณไม่ได้คาดว่าจะได้รับอีเมลนี้ อย่าดำเนินการต่อและโทรหาฝ่ายไอที`,
  },
  lo: {
    subject: (company) => `IT Support: ເລີ່ມການຊ່ວຍເຫຼືອທາງໄກ (${company})`,
    heading: "ເລີ່ມການຊ່ວຍເຫຼືອທາງໄກ",
    sentence: (name, company) => `${name} ຈາກຝ່າຍໄອທີຂອງ ${company} ຕ້ອງການເລີ່ມການຊ່ວຍເຫຼືອທາງໄກກັບທ່ານ. ກົດປຸ່ມ ແລ້ວເປີດໄຟລ໌. ແອັບຈະເຊື່ອມຕໍ່ເອງ`,
    button: "ເລີ່ມການຊ່ວຍເຫຼືອ",
    closing: (m) => `ການຊ່ວຍເຫຼືອນີ້ຖືກເຂົ້າລະຫັດ. ຊ່າງເທັກນິກຈະເຫັນໜ້າຈໍຂອງທ່ານ ຫຼັງຈາກທ່ານອະນຸຍາດເທົ່ານັ້ນ ແລະ ທ່ານຢຸດການຊ່ວຍເຫຼືອໄດ້ທຸກເວລາ. ລິ້ງໃຊ້ໄດ້ເທື່ອດຽວ ພາຍໃນ ${m} ນາທີ. ຖ້າທ່ານບໍ່ໄດ້ຄາດວ່າຈະໄດ້ຮັບອີເມວນີ້ ຢ່າດຳເນີນການຕໍ່ ແລະ ໂທຫາຝ່າຍໄອທີ`,
  },
};

/** The page address in an e-mailed link: `https://<INVITE_HOST>/d/<L>?l=<lang>`. */
export function linkUrl(link: string, lang: "en" | "th" | "lo"): string {
  if (!LINK_RE.test(link)) throw new InviteTextError("link must be a 43-character token");
  return `https://${INVITE_HOST}/d/${link}?l=${lang}`;
}

/**
 * The link-only employee e-mail. Four paragraphs per language (heading, sentence, the button line `Label: URL`, closing); Thai or
 * Lao first, then English below the separator. `heading` is the first language's heading (the mail frame's title). Every value is
 * sanitised and whitespace-collapsed, so a newline in a name cannot add a paragraph.
 */
export function buildLinkText(input: LinkTextInput): { subject: string; text: string; heading: string } {
  if (!LINK_RE.test(input.link)) throw new InviteTextError("link must be a 43-character token");
  if (!Number.isInteger(input.ttlMin) || input.ttlMin < LIMITS.linkTtlMinMin || input.ttlMin > LIMITS.linkTtlMinMax) throw new InviteTextError("ttlMin must be 15 to 240");
  const clean = (v: string, max: number): string => sanitizeForDisplay(v, max).replace(/\s+/g, " ").trim();
  const name = clean(input.technicianName, 100), company = clean(input.company, 100);
  if (!name || !company) throw new InviteTextError("technician name and company are required");
  const first = input.lang === "la" ? "lo" : input.lang;
  const langs: Array<"en" | "th" | "lo"> = first === "en" ? ["en"] : [first, "en"];
  const subject = langs.map((l) => LINK_STRINGS[l].subject(company)).join(" / ").slice(0, 200);
  const text = langs
    .map((l) => {
      const s = LINK_STRINGS[l];
      return [s.heading, s.sentence(name, company), `${s.button}: ${linkUrl(input.link, l)}`, s.closing(input.ttlMin)].join("\n\n");
    })
    .join("\n\n----------------------------------------\n\n");
  return { subject, text, heading: LINK_STRINGS[langs[0]!].heading };
}
