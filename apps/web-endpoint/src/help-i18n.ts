// The strings of the help page in English, Thai and Lao (docs/design/help-redesign.md section 2.4). Pure data and two helpers.
export type Lang = "en" | "th" | "lo";
export const LANGS: readonly Lang[] = ["en", "th", "lo"];
export const LANG_LABEL: Record<Lang, string> = { en: "EN", th: "ไทย", lo: "ລາວ" };

export type Key =
  | "mark" | "title" | "intro" | "label" | "continue" | "note" | "footer" | "checking" | "checkingLink" | "nine" | "badCode" | "badLink" | "tooMany" | "usedUp" | "offline"
  | "yourTech" | "techLine" | "isThis" | "download" | "forMac" | "winInstead" | "forWin" | "macInstead" | "step1" | "step2Mac" | "step2Win" | "keepHint" | "step3" | "until" | "otherCode"
  | "phonePage" | "phoneMail" | "dlMac" | "dlWin" | "share" | "noJs";

export const STRINGS: Record<Lang, Record<Key, string>> = {
  en: {
    mark: "IT Support",
    title: "Get help from IT",
    intro: "Type the 9-digit help code your IT technician gave you by phone or e-mail.",
    label: "Help code",
    continue: "Continue",
    note: "The code works for 10 minutes. No code? Call your hotel's IT team.",
    footer: "The technician sees your screen only after you allow it. You can end the session at any time.",
    checking: "Checking the code…",
    checkingLink: "Checking your link…",
    nine: "The code has 9 digits.",
    badCode: "That code is not valid, has expired, or was already used. Ask IT for a new code.",
    badLink: "This link has expired or was already used. Ask IT for a new one.",
    tooMany: "Too many attempts. Wait a few minutes and try again, or ask IT for a new code.",
    usedUp: "This code has been looked up too many times. Ask IT for a new code.",
    offline: "Could not reach the support server. Try again in a minute.",
    yourTech: "Your technician",
    techLine: "{account} · IT, {company}",
    isThis: "Is this the person you are speaking with? If not, close this page and call IT.",
    download: "Download support app",
    forMac: "For Mac (Apple and Intel)",
    winInstead: "Windows instead",
    forWin: "For Windows",
    macInstead: "Mac instead",
    step1: "Open the downloaded file. It connects by itself.",
    step2Mac: "First time on a Mac: System Settings › Privacy & Security › Open Anyway.",
    step2Win: "First time on Windows: More info › Run anyway.",
    keepHint: "If your browser warns about the file, choose Keep.",
    step3: "When your technician starts, allow the access they ask for.",
    until: "Link valid until {time} ({zone}). You can end the session at any time.",
    otherCode: "Use a different code",
    phonePage: "Open this page on the Mac or Windows PC that needs help.",
    phoneMail: "Open this e-mail on the Mac or Windows PC that needs help.",
    dlMac: "Download for Mac",
    dlWin: "Download for Windows",
    share: "Can't install apps? Share your screen in the browser instead.",
    noJs: "This page needs JavaScript. Turn it on, or ask IT for help.",
  },
  th: {
    mark: "IT Support",
    title: "ขอความช่วยเหลือจากฝ่ายไอที",
    intro: "พิมพ์รหัสขอความช่วยเหลือ 9 หลักที่ช่างไอทีให้คุณทางโทรศัพท์หรืออีเมล",
    label: "รหัสขอความช่วยเหลือ",
    continue: "ดำเนินการต่อ",
    note: "รหัสใช้ได้ 10 นาที ไม่มีรหัส? โทรหาทีมไอทีของโรงแรม",
    footer: "ช่างเทคนิคจะเห็นหน้าจอของคุณหลังจากคุณอนุญาตเท่านั้น คุณจบการช่วยเหลือได้ทุกเมื่อ",
    checking: "กำลังตรวจสอบรหัส…",
    checkingLink: "กำลังตรวจสอบลิงก์…",
    nine: "รหัสมี 9 หลัก",
    badCode: "รหัสนี้ไม่ถูกต้อง หมดอายุ หรือถูกใช้แล้ว กรุณาขอรหัสใหม่จากฝ่ายไอที",
    badLink: "ลิงก์นี้หมดอายุหรือถูกใช้แล้ว กรุณาขอลิงก์ใหม่จากฝ่ายไอที",
    tooMany: "ลองหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่ หรือขอรหัสใหม่จากฝ่ายไอที",
    usedUp: "รหัสนี้ถูกค้นหาหลายครั้งเกินไป กรุณาขอรหัสใหม่จากฝ่ายไอที",
    offline: "ติดต่อเซิร์ฟเวอร์ไม่ได้ กรุณาลองใหม่ในอีกสักครู่",
    yourTech: "ช่างเทคนิคของคุณ",
    techLine: "{account} · ฝ่ายไอที, {company}",
    isThis: "นี่คือคนที่คุณกำลังคุยด้วยใช่ไหม ถ้าไม่ใช่ ให้ปิดหน้านี้แล้วโทรหาฝ่ายไอที",
    download: "ดาวน์โหลดแอปช่วยเหลือ",
    forMac: "สำหรับ Mac (Apple และ Intel)",
    winInstead: "ใช้ Windows แทน",
    forWin: "สำหรับ Windows",
    macInstead: "ใช้ Mac แทน",
    step1: "เปิดไฟล์ที่ดาวน์โหลด แอปจะเชื่อมต่อเอง",
    step2Mac: "ครั้งแรกบน Mac: System Settings › Privacy & Security › Open Anyway",
    step2Win: "ครั้งแรกบน Windows: More info › Run anyway",
    keepHint: "ถ้าเบราว์เซอร์แจ้งเตือนเกี่ยวกับไฟล์ ให้เลือก Keep",
    step3: "เมื่อช่างเทคนิคเริ่ม ให้อนุญาตสิทธิ์ที่เขาขอ",
    until: "ลิงก์ใช้ได้ถึง {time} ({zone}) คุณจบการช่วยเหลือได้ทุกเมื่อ",
    otherCode: "ใช้รหัสอื่น",
    phonePage: "เปิดหน้านี้บนเครื่อง Mac หรือ Windows ที่ต้องการความช่วยเหลือ",
    phoneMail: "เปิดอีเมลนี้บนเครื่อง Mac หรือ Windows ที่ต้องการความช่วยเหลือ",
    dlMac: "ดาวน์โหลดสำหรับ Mac",
    dlWin: "ดาวน์โหลดสำหรับ Windows",
    share: "ติดตั้งแอปไม่ได้? แชร์หน้าจอผ่านเบราว์เซอร์แทน",
    noJs: "หน้านี้ต้องใช้ JavaScript กรุณาเปิดใช้ หรือขอความช่วยเหลือจากฝ่ายไอที",
  },
  lo: {
    mark: "IT Support",
    title: "ຂໍຄວາມຊ່ວຍເຫຼືອຈາກຝ່າຍໄອທີ",
    intro: "ພິມລະຫັດຂໍຄວາມຊ່ວຍເຫຼືອ 9 ຕົວເລກ ທີ່ຊ່າງໄອທີໃຫ້ທ່ານທາງໂທລະສັບ ຫຼື ອີເມວ",
    label: "ລະຫັດຂໍຄວາມຊ່ວຍເຫຼືອ",
    continue: "ສືບຕໍ່",
    note: "ລະຫັດໃຊ້ໄດ້ 10 ນາທີ. ບໍ່ມີລະຫັດ? ໂທຫາທີມໄອທີຂອງໂຮງແຮມ",
    footer: "ຊ່າງເທັກນິກຈະເຫັນໜ້າຈໍຂອງທ່ານ ຫຼັງຈາກທ່ານອະນຸຍາດເທົ່ານັ້ນ. ທ່ານຢຸດການຊ່ວຍເຫຼືອໄດ້ທຸກເວລາ",
    checking: "ກຳລັງກວດລະຫັດ…",
    checkingLink: "ກຳລັງກວດລິ້ງ…",
    nine: "ລະຫັດມີ 9 ຕົວເລກ",
    badCode: "ລະຫັດນີ້ບໍ່ຖືກຕ້ອງ, ໝົດອາຍຸ ຫຼື ຖືກໃຊ້ແລ້ວ. ກະລຸນາຂໍລະຫັດໃໝ່ຈາກຝ່າຍໄອທີ",
    badLink: "ລິ້ງນີ້ໝົດອາຍຸ ຫຼື ຖືກໃຊ້ແລ້ວ ກະລຸນາຂໍລິ້ງໃໝ່ຈາກຝ່າຍໄອທີ",
    tooMany: "ລອງຫຼາຍເທື່ອເກີນໄປ. ກະລຸນາລໍຖ້າຈັກໜ້ອຍແລ້ວລອງໃໝ່ ຫຼື ຂໍລະຫັດໃໝ່ຈາກຝ່າຍໄອທີ",
    usedUp: "ລະຫັດນີ້ຖືກຄົ້ນຫາຫຼາຍເທື່ອເກີນໄປ. ກະລຸນາຂໍລະຫັດໃໝ່ຈາກຝ່າຍໄອທີ",
    offline: "ຕິດຕໍ່ເຊີບເວີບໍ່ໄດ້. ກະລຸນາລອງໃໝ່ໃນອີກຈັກໜ້ອຍ",
    yourTech: "ຊ່າງເທັກນິກຂອງທ່ານ",
    techLine: "{account} · ຝ່າຍໄອທີ, {company}",
    isThis: "ນີ້ແມ່ນຄົນທີ່ທ່ານກຳລັງລົມນຳບໍ່? ຖ້າບໍ່ແມ່ນ, ໃຫ້ປິດໜ້ານີ້ ແລ້ວໂທຫາຝ່າຍໄອທີ",
    download: "ດາວໂຫຼດແອັບຊ່ວຍເຫຼືອ",
    forMac: "ສຳລັບ Mac (Apple ແລະ Intel)",
    winInstead: "ໃຊ້ Windows ແທນ",
    forWin: "ສຳລັບ Windows",
    macInstead: "ໃຊ້ Mac ແທນ",
    step1: "ເປີດໄຟລ໌ທີ່ດາວໂຫຼດ. ແອັບຈະເຊື່ອມຕໍ່ເອງ",
    step2Mac: "ຄັ້ງທຳອິດໃນ Mac: System Settings › Privacy & Security › Open Anyway",
    step2Win: "ຄັ້ງທຳອິດໃນ Windows: More info › Run anyway",
    keepHint: "ຖ້າບຣາວເຊີແຈ້ງເຕືອນກ່ຽວກັບໄຟລ໌ ໃຫ້ເລືອກ Keep",
    step3: "ເມື່ອຊ່າງເທັກນິກເລີ່ມ, ໃຫ້ອະນຸຍາດສິດທີ່ເຂົາຂໍ",
    until: "ລິ້ງໃຊ້ໄດ້ເຖິງ {time} ({zone}). ທ່ານຢຸດການຊ່ວຍເຫຼືອໄດ້ທຸກເວລາ",
    otherCode: "ໃຊ້ລະຫັດອື່ນ",
    phonePage: "ເປີດໜ້ານີ້ໃນເຄື່ອງ Mac ຫຼື Windows ທີ່ຕ້ອງການຄວາມຊ່ວຍເຫຼືອ",
    phoneMail: "ເປີດອີເມວນີ້ໃນເຄື່ອງ Mac ຫຼື Windows ທີ່ຕ້ອງການຄວາມຊ່ວຍເຫຼືອ",
    dlMac: "ດາວໂຫຼດສຳລັບ Mac",
    dlWin: "ດາວໂຫຼດສຳລັບ Windows",
    share: "ຕິດຕັ້ງແອັບບໍ່ໄດ້? ແບ່ງປັນໜ້າຈໍຜ່ານບຣາວເຊີແທນ",
    noJs: "ໜ້ານີ້ຕ້ອງໃຊ້ JavaScript. ກະລຸນາເປີດໃຊ້ ຫຼື ຂໍຄວາມຊ່ວຍເຫຼືອຈາກຝ່າຍໄອທີ",
  },
};

/** `fill("{a} and {b}", {a: "x", b: "y"})`. A missing value stays as written. */
export function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{([A-Za-z]+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}

function asLang(v: string | undefined | null): Lang | undefined {
  const x = (v ?? "").trim().toLowerCase();
  if (x === "en" || x === "th" || x === "lo") return x;
  if (x === "la") return "lo";   // Talio's page code for Lao
  return undefined;
}

/**
 * The page language (D-H7): `?l=en|th|lo` (the e-mail adds it; `la` is Lao), else the first of `navigator.languages` that is th, lo or en
 * (region tags like `th-TH` count), else English. Anything else in `?l=` is ignored.
 */
export function pickLang(search: string, languages: readonly string[] = []): Lang {
  const fromQuery = asLang(new URLSearchParams(search).get("l"));
  if (fromQuery) return fromQuery;
  for (const l of languages) { const found = asLang(String(l).split("-")[0]); if (found) return found; }
  return "en";
}
