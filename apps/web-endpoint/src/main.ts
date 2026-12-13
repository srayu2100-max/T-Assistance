import "./zod-config.js";
import type { Capability } from "@t-assistance/protocol";
import "./style.css";
import { JoinFailure, WebEndpoint, type ApprovalRequest } from "./endpoint.js";
import { promptText } from "./model.js";
import { detectOs, foundFromLookup, foundFromStatus, groupInput, helpLookup, linkStatus, prefillFromSearch, warnsOnDownload, type Found, type Os } from "./help-lookup.js";
import { STRINGS, pickLang, type Key, type Lang } from "./help-i18n.js";
import { codeStep, el, foundCard, header, problemCard, waitingCard, type Mode } from "./help-view.js";

/**
 * The employee help page (docs/design/help-redesign.md): /help (code first), /d/<link> (an e-mailed link) and the legacy help.html#t=<tenant>,
 * plus the view-and-chat web endpoint: the no-install fallback an employee opens in a desktop browser.
 * Every string below reaches the page through textContent, never innerHTML.
 */
const app = document.getElementById("app");
if (!app) throw new Error("Missing #app element");

const banner = el("div", { id: "banner", role: "status" });
const bannerText = el("span");
const stopBtn = el("button", { type: "button", textContent: "Stop sharing" });
banner.append(bannerText, stopBtn);
document.body.prepend(banner);

// Talio hosting (T1): the page names its function in <meta name="ta-function"> (set when the page is built, so a link cannot point
// it at another server). The company's tenant key arrives in the address after the #: help.html#t=<16 characters> (old links, bookmarks).
// Without it (the short address /help) the page starts with the CODE step: the typed code, sent in the request body, tells the
// function which company it belongs to (docs/design/v2-ways-to-help.md D-W1).
const fn = document.querySelector('meta[name="ta-function"]')?.getAttribute("content") ?? "";
const hashTenant = /^#?t=([A-Za-z2-7]{16})$/.exec(location.hash)?.[1];
let ep: WebEndpoint = makeEndpoint(hashTenant);
function makeEndpoint(tenant?: string): WebEndpoint {
  return new WebEndpoint({ baseUrl: fn.replace(/\/+$/, ""), ...(fn && tenant ? { tenant } : {}), fetchFn: fetch.bind(window), WebSocketCtor: WebSocket, RTCPeerConnection });
}


// What the page is showing. Kept in memory only: the code and the link are never written to storage (item 71).
const linkPath = /^\/d\/([A-Za-z0-9_-]{43})\/?$/.exec(location.pathname)?.[1];
const mode: "legacy" | "code" | "link" = !fn || hashTenant ? "legacy" : linkPath ? "link" : "code";
type Step = "code" | "waiting" | "found" | "problem" | "joined";
const st: { lang: Lang; os: Os; mode: typeof mode; step: Step; code: string; found?: Found; problem?: Key; busy: boolean; msg?: () => string } = {
  lang: pickLang(location.search, navigator.languages ?? [navigator.language]),
  os: detectOs({ userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints, userAgentData: (navigator as { userAgentData?: { platform?: string; mobile?: boolean } }).userAgentData }),
  mode, step: mode === "link" ? "waiting" : "code", code: "", busy: false,
};
const T = (): Record<Key, string> => STRINGS[st.lang];

const status = el("p", { role: "status", class: "status" });
const prompts = el("div");
const chat = el("div", { class: "card" });
const chatLog = el("div", { id: "chatlog" });
const chatInput = el("input", { type: "text", maxLength: 2000, ariaLabel: "Message" });
const chatSend = el("button", { type: "button", textContent: "Send" });
chat.append(el("h2", {}, "Chat"), chatLog, chatInput, chatSend);
chat.hidden = true;
const endBtn = el("button", { type: "button", class: "danger", textContent: "End this session" });
endBtn.hidden = true;

stopBtn.onclick = () => void ep.stopSharing();
endBtn.onclick = () => void ep.end();
const sendChat = () => {
  const t = chatInput.value;
  chatInput.value = "";
  void ep.sendChat(t);
};
chatSend.onclick = sendChat;
chatInput.onkeydown = (e) => e.key === "Enter" && sendChat();

function renderBanner(): void {
  banner.classList.toggle("on", ep.sharing && !ep.isEnded);
  bannerText.textContent = ep.banner();
}

function showRequest(req: ApprovalRequest): void {
  const t = req.technician;
  const box = el("div", { class: "card" });
  box.append(el("h2", {}, `${t.displayName} wants to help you`));
  if (t.account) box.append(el("div", {}, `Talio account: ${t.account}`));
  if (t.company) box.append(el("div", {}, `Company: ${t.company}`));
  if (t.email) box.append(el("div", {}, `Email: ${t.email}`));
  if (t.department) box.append(el("div", {}, `Department: ${t.department}`));
  if (t.teams.length) box.append(el("div", {}, `Teams: ${t.teams.join(", ")}`));
  box.append(el("p", { class: "muted" }, "This identity comes from your company's sign-in, not from anything the technician typed."));
  const boxes = new Map<Capability, HTMLInputElement>();
  for (const cap of req.requested) {
    const cb = el("input", { type: "checkbox", checked: true });
    boxes.set(cap, cb);
    box.append(el("label", {}, cb, ` ${promptText(cap, t.displayName)}`), el("br"));
  }
  if (req.requested.includes("view")) box.append(el("p", { class: "muted" }, "If you allow screen sharing, your browser will ask which screen or window to share."));
  const allow = el("button", { type: "button", class: "primary", textContent: "Allow" });
  const decline = el("button", { type: "button", textContent: "Decline" });
  allow.onclick = async () => {
    const granted = [...boxes].filter(([, b]) => b.checked).map(([c]) => c);
    let screen: MediaStream | undefined;
    if (granted.includes("view")) {
      try {
        // Called inside this click handler: the browser requires a user gesture, and nothing is captured before it.
        screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      } catch {
        say(() => "Screen sharing was cancelled, so the screen is not shared.");
      }
    }
    ep.approve(req.participantId, granted, screen);
    box.remove();
  };
  decline.onclick = () => {
    ep.decline(req.participantId);
    box.remove();
  };
  box.append(el("div", {}, allow, " ", decline));
  prompts.append(box);
}

function showSas(participantId: string, name: string): void {
  const box = el("div", { class: "card" });
  box.append(el("h2", {}, "Security check"));
  box.append(el("p", {}, `Ask ${name} to read out the 6-digit code shown on their screen (phone or in person). Type exactly what you hear. Do not type a code that anyone sends you in writing.`));
  const input = el("input", { type: "text", inputMode: "numeric", autocomplete: "off", maxLength: 7, ariaLabel: "Security code" });
  const ok = el("button", { type: "button", class: "primary", textContent: "Check" });
  ok.onclick = () => (ep.confirmSas(participantId, (input as HTMLInputElement).value), box.remove());
  box.append(el("div", {}, input, " ", ok));
  prompts.append(box);
}

function listen(): void {
ep.on((e) => {
  switch (e.type) {
    case "change":
      renderBanner();
      break;
    case "request":
      showRequest(e.request);
      break;
    case "sas":
      showSas(e.participantId, e.name);
      break;
    case "chat":
      chatLog.append(el("div", {}, `${e.name}: ${e.text}`));
      chatLog.scrollTop = chatLog.scrollHeight;
      break;
    case "notice":
      prompts.append(el("div", { class: `notice ${e.level}` }, e.text));
      break;
    case "ended":
      say(() => `The session is over (${e.reason}). Nothing is shared any more. You can close this page.`);
      prompts.replaceChildren();
      chat.hidden = true;
      endBtn.hidden = true;
      renderBanner();
      break;
  }
});
}
listen();


const shell = el("div", { id: "shell" });

/** One status line: in the code step's own line when that is on screen, else in the line under the card. */
function say(msg?: () => string): void {
  if (msg) st.msg = msg; else delete st.msg;
  paintMsg();
}
function paintMsg(): void {
  const text = st.msg ? st.msg() : "";
  const inCard = shell.querySelector<HTMLElement>("#msg");
  if (inCard) { inCard.textContent = text; status.textContent = ""; } else status.textContent = text;
}

/** Rebuilds the screen from `st`. Called after every change (a language switch included), so nothing is out of step. */
function render(): void {
  const t = T();
  document.documentElement.lang = st.lang;
  document.title = `${t.mark} · ${t.title}`;
  const hooks = { lang: st.lang, onLang: (l: Lang) => { st.lang = l; render(); }, showReset: st.step === "found", onReset: reset };
  let card: HTMLElement | undefined;
  let focusCode: (() => void) | undefined;
  if (st.step === "code") {
    const c = codeStep(t);
    const had = shell.contains(document.activeElement) && (document.activeElement as HTMLElement | null)?.id === "code";
    c.code.value = st.code;
    c.go.disabled = st.busy;
    c.code.addEventListener("input", () => {
      const g = groupInput(c.code.value, c.code.selectionStart ?? c.code.value.length);
      c.code.value = g.value; c.code.setSelectionRange(g.caret, g.caret); st.code = g.value;
    });
    c.code.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text");
      if (text === undefined) return;
      e.preventDefault();   // the box holds 11 characters: a paste with spaces or dashes must be grouped before it is cut
      const a = c.code.selectionStart ?? c.code.value.length, b = c.code.selectionEnd ?? a;
      const g = groupInput(c.code.value.slice(0, a) + text + c.code.value.slice(b), a + text.length);
      c.code.value = g.value; c.code.setSelectionRange(g.caret, g.caret); st.code = g.value;
    });
    c.form.addEventListener("submit", (e) => { e.preventDefault(); void submitCode(); });
    card = c.root;
    if (had) focusCode = () => { c.code.focus(); const n = st.code.length; c.code.setSelectionRange(n, n); };
  } else if (st.step === "waiting") card = waitingCard(t.checkingLink);
  else if (st.step === "problem") card = problemCard(t[st.problem ?? "badLink"]);
  else if (st.step === "found" && st.found) card = foundCard(t, st.found, st.os, st.mode === "link" ? "link" : "code", { keepHint: warnsOnDownload(navigator.userAgent), ...(st.mode === "code" ? { onShare: () => void shareInBrowser() } : {}) });
  shell.replaceChildren(header(t, hooks), ...(card ? [card] : []), status);
  paintMsg();
  focusCode?.();
}

function reset(): void {
  // "Use a different code": the field, the result and the messages are forgotten; from an e-mailed link the address goes back to /help.
  st.step = "code"; st.code = ""; delete st.found; delete st.problem; st.busy = false; say();
  if (st.mode === "link") { st.mode = "code"; try { history.replaceState(null, "", "/help"); } catch { /* the address stays; the page still works */ } }
  render();
}

/** Starts the browser screen-share path: the same join as before, with the code and the company key. */
async function joinInBrowser(codeText: string): Promise<void> {
  const { technician } = await ep.join(codeText);
  st.step = "joined";
  say(() => `Connecting you with ${technician.displayName}. Nothing is shared until you say so.`);
  render();
  await ep.connect();
  chat.hidden = false;
  endBtn.hidden = false;
}

async function shareInBrowser(): Promise<void> {
  const f = st.found;
  if (!f?.tenant) return;
  ep = makeEndpoint(f.tenant);
  listen();
  say(() => "Joining...");
  try { await joinInBrowser(st.code); } catch (err) {
    say(() => (err instanceof JoinFailure ? err.message : "Something went wrong. Try again."));
    st.step = "found"; render();
  }
}

async function submitCode(): Promise<void> {
  if (st.busy) return;
  st.busy = true; render();
  try {
    if (st.mode === "legacy") {
      say(() => "Joining...");
      await joinInBrowser(st.code);
      return;
    }
    say(() => T().checking); paintMsg();
    const r = await helpLookup(fetch.bind(window), fn, st.code);
    if (!r.ok) { say(() => T()[r.key]); return; }
    st.found = foundFromLookup(r.found); st.step = "found"; say();
  } catch (err) {
    say(() => (err instanceof JoinFailure ? err.message : "Something went wrong. Try again."));
  } finally { st.busy = false; render(); }
}

async function openLink(link: string): Promise<void> {
  const r = await linkStatus(fetch.bind(window), fn, link);
  if (r.ok) { st.found = foundFromStatus(link, r.status); st.step = "found"; } else { st.problem = r.key === "offline" ? "offline" : r.key === "tooMany" ? "tooMany" : "badLink"; st.step = "problem"; }
  render();
}

// ?c=<9 digits> fills the box and is removed from the address at once; the page never submits by itself (D-H9, item 72).
if (st.mode === "code") {
  const q = new URLSearchParams(location.search);
  if (q.has("c")) {
    const c = prefillFromSearch(location.search);   // only exactly 9 digits fill the box; whatever else was there is dropped all the same
    if (c) st.code = c;
    q.delete("c");
    try { history.replaceState(null, "", location.pathname + (q.size ? "?" + q.toString() : "") + location.hash); } catch { /* ignore */ }
  }
}

app.append(shell, prompts, chat, endBtn);
render();
if (st.mode === "link" && linkPath) void openLink(linkPath);
