// The help page's screens as pure builders (docs/design/help-redesign.md 2.1, 2.3): they build DOM and set every text with
// textContent. No innerHTML, no style attributes (the page has a strict CSP), no network, no storage.
import { downloadPath, type Found, type Os } from "./help-lookup.js";
import { LANGS, LANG_LABEL, STRINGS, fill, type Lang } from "./help-i18n.js";

type Dict = Record<keyof typeof STRINGS["en"], string>;
export type Mode = "code" | "link";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  const { class: cls, ...rest } = props;
  Object.assign(e, rest);
  if (cls) e.className = cls;
  for (const k of kids) e.append(k);
  return e;
}

/** `HH:MM` in the company's zone (24-hour), and the zone's name. An unknown or missing zone, or a bad time, falls back to UTC (and says UTC). */
export function formatUntil(iso: string, timeZone?: string): { time: string; zone: string } {
  const d = new Date(iso);
  const hm = (tz: string): string => {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${get("hour")}:${get("minute")}`;
  };
  if (Number.isNaN(d.getTime())) return { time: "--:--", zone: timeZone || "UTC" };
  if (timeZone) { try { return { time: hm(timeZone), zone: timeZone }; } catch { /* unknown zone: UTC below */ } }
  return { time: hm("UTC"), zone: "UTC" };
}

/** Two upper-case letters for a Latin name ("Somchai P." gives SP, "Somchai" gives SO); the first grapheme for any other script. */
export function initials(name: string): string {
  const words = name.split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
  const first = words[0] ?? "";
  if (!first) return "?";
  const graphemes = (s: string): string[] => (typeof Intl.Segmenter === "function" ? [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].map((x) => x.segment) : Array.from(s));
  if (!/^[A-Za-z]/.test(first)) return graphemes(first)[0] ?? "?";
  const letters = words.length > 1 ? (first[0]! + (words[1]!.match(/[A-Za-z]/)?.[0] ?? "")) : first.slice(0, 2);
  return letters.toUpperCase();
}

/** Fits a logo into 180x72 without enlarging it (whole pixels). */
export function fitLogo(w: number, h: number, maxW = 180, maxH = 72): { w: number; h: number } {
  const k = Math.min(1, maxW / w, maxH / h);
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

export interface HeaderHooks { lang: Lang; onLang: (l: Lang) => void; showReset?: boolean; onReset?: () => void }
/** "IT Support" on the left; on the right the "Use a different code" link (found screen) and the EN / ไทย / ລາວ pill. */
export function header(t: Dict, h: HeaderHooks): HTMLElement {
  const pill = el("div", { class: "pill", role: "group", ariaLabel: "Language" });
  for (const l of LANGS) {
    const b = el("button", { type: "button", class: "pill-btn", textContent: LANG_LABEL[l], lang: l });
    b.setAttribute("data-lang", l);
    b.setAttribute("aria-pressed", String(l === h.lang));
    b.onclick = () => h.onLang(l);
    pill.append(b);
  }
  const right = el("div", { class: "hdr-right" });
  if (h.showReset) {
    const a = el("button", { type: "button", id: "otherCode", class: "linklike", textContent: t.otherCode });
    a.onclick = () => h.onReset?.();
    right.append(a);
  }
  right.append(pill);
  return el("header", { class: "hdr" }, el("span", { class: "mark", textContent: t.mark }), right);
}

export interface CodeStep { root: HTMLElement; form: HTMLFormElement; code: HTMLInputElement; go: HTMLButtonElement; msg: HTMLElement }
/** Screen 1: title, intro, label, the code box, Continue, the 10-minute note and the footer. `msg` is the (empty) status line under the button. */
export function codeStep(t: Dict): CodeStep {
  const code = el("input", { id: "code", name: "code", type: "text", inputMode: "numeric", autocomplete: "off", placeholder: "000 000 000", maxLength: 11, required: true });
  code.setAttribute("autocapitalize", "off"); code.setAttribute("spellcheck", "false");
  const go = el("button", { type: "submit", class: "primary block", textContent: t.continue });
  const form = el("form", { id: "join" }, el("label", { htmlFor: "code", textContent: t.label }), code, go);
  const msg = el("p", { id: "msg", class: "msg", role: "status" });
  const root = el("div", { class: "card", id: "codeStep" }, el("h1", { textContent: t.title }), el("p", { class: "lead", textContent: t.intro }), form, msg, el("p", { class: "note", textContent: t.note }), el("p", { class: "foot", textContent: t.footer }));
  return { root, form, code, go, msg };
}

/** The error card for a bad e-mailed link (no code box: there is nothing to type). */
export function problemCard(text: string): HTMLElement { return el("div", { class: "card", id: "problem" }, el("p", { class: "bad", role: "alert", textContent: text })); }
/** The "checking" card shown while the link is looked up. */
export function waitingCard(text: string): HTMLElement { return el("div", { class: "card", id: "waiting" }, el("p", { class: "lead", role: "status", textContent: text })); }

export interface FoundHooks { onShare?: () => void; /** Windows in Chrome or Edge: those browsers may warn about the downloaded file, so one line says to choose Keep. */ keepHint?: boolean }
/**
 * Screens 2 and 4: the hotel's logo band and company name, the technician box, ONE download button (Mac or Windows; none on a phone),
 * the three steps and the "link valid until" line. With no logo there is only the company name. `mode` decides the phone note and
 * whether the browser-share fallback is offered (it needs the code, so code mode only).
 */
export function foundCard(t: Dict, f: Found, os: Os, mode: Mode, hooks: FoundHooks = {}): HTMLElement {
  const card = el("div", { class: "card found", id: "found" });
  const body = el("div", { class: "body" });
  const band = el("div", { class: "band", id: "band" });
  if (f.logo) {
    const fit = fitLogo(f.logo.w, f.logo.h);
    const img = el("img", { class: "logo", src: f.logo.src, alt: "", width: fit.w, height: fit.h });
    img.setAttribute("decoding", "async");
    // A logo that does not load leaves no broken box: the name stays (item 69).
    img.addEventListener("error", () => img.remove());
    band.append(img);
  }
  band.append(el("div", { class: "company", id: "company", textContent: f.company }));
  card.append(band, body);

  const avatar = el("div", { class: "avatar", id: "avatar", textContent: initials(f.technicianName) });
  avatar.setAttribute("aria-hidden", "true");
  const tech = el("div", { class: "tech", id: "who" },
    avatar,
    el("div", { class: "tech-text" },
      el("div", { class: "tech-label", textContent: t.yourTech }),
      el("div", { class: "tech-name", id: "techName", textContent: f.technicianName }),
      el("div", { class: "tech-line", id: "techLine", textContent: f.technicianAccount ? fill(t.techLine, { account: f.technicianAccount, company: f.company }) : fill(t.techLine, { account: "", company: f.company }).replace(/^\s*·\s*/, "") })));
  body.append(tech, el("p", { class: "note", textContent: t.isThis }));

  const dl = el("div", { id: "dl", class: "dl" });
  if (os === "mac" || os === "win") {
    const other = os === "mac" ? "win" : "mac";
    const main = el("a", { class: "btn primary block", id: "dlMain", href: downloadPath(f.link, os), textContent: t.download });
    main.setAttribute("data-os", os);
    const alt = el("a", { id: "dlOther", href: downloadPath(f.link, other), textContent: os === "mac" ? t.winInstead : t.macInstead });
    dl.append(main);
    if (hooks.keepHint && os === "win") dl.append(el("p", { class: "small", id: "keepHint", textContent: t.keepHint }));
    dl.append(el("p", { class: "small", id: "dlSmall" }, (os === "mac" ? t.forMac : t.forWin) + " · ", alt));
  } else {
    dl.append(el("p", { class: "phone-note", id: "phoneNote", role: "note", textContent: mode === "link" ? t.phoneMail : t.phonePage }));
    if (os === "other") dl.append(el("p", { class: "small" }, el("a", { id: "dlMac", href: downloadPath(f.link, "mac"), textContent: t.dlMac }), " · ", el("a", { id: "dlWin", href: downloadPath(f.link, "win"), textContent: t.dlWin })));
  }
  body.append(dl);

  const li = (...parts: string[]) => el("li", {}, el("div", { class: "step-text" }, ...parts.map((p) => el("div", { textContent: p }))));
  body.append(el("ol", { class: "steps", id: "steps" }, li(t.step1), os === "mac" ? li(t.step2Mac) : os === "win" ? li(t.step2Win) : li(t.step2Mac, t.step2Win), li(t.step3)));

  if (mode === "code" && hooks.onShare) {
    const share = el("button", { type: "button", id: "browserShare", class: "linklike small", textContent: t.share });
    share.onclick = () => hooks.onShare?.();
    body.append(el("p", { id: "noInstall" }, share));
  }
  const u = formatUntil(f.expiresAt, f.timeZone);
  body.append(el("p", { class: "foot", id: "until", textContent: fill(t.until, { time: u.time, zone: u.zone }) }));
  return card;
}
