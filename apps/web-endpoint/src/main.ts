import type { Capability } from "@t-assistance/protocol";
import "./style.css";
import { JoinFailure, WebEndpoint, type ApprovalRequest } from "./endpoint.js";
import { promptText } from "./model.js";

/**
 * View-and-chat web endpoint: the no-install fallback an employee opens in a desktop browser.
 * Every string below reaches the page through textContent, never innerHTML.
 */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  const { class: cls, ...rest } = props;
  Object.assign(e, rest);
  if (cls) e.className = cls;
  for (const k of kids) e.append(k);
  return e;
}

const app = document.getElementById("app");
if (!app) throw new Error("Missing #app element");

const banner = el("div", { id: "banner", role: "status" });
const bannerText = el("span");
const stopBtn = el("button", { type: "button", textContent: "Stop sharing" });
banner.append(bannerText, stopBtn);
document.body.prepend(banner);

// Talio hosting (T1): the page names its function in <meta name="ta-function"> (set when the page is built, so a link cannot point
// it at another server) and the company's tenant key arrives in the address after the #: help.html#t=<16 characters>.
const fn = document.querySelector('meta[name="ta-function"]')?.getAttribute("content") ?? "";
const tenant = /^#?t=([A-Za-z2-7]{16})$/.exec(location.hash)?.[1];
if (fn && !tenant) {
  app.textContent = "This help link is incomplete. Ask IT for the link again.";
  throw new Error("missing tenant key");
}
const ep = new WebEndpoint({ baseUrl: fn.replace(/\/+$/, ""), ...(fn ? { tenant } : {}), fetchFn: fetch.bind(window), WebSocketCtor: WebSocket, RTCPeerConnection });

const status = el("p", { role: "status", class: "muted" });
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
        status.textContent = "Screen sharing was cancelled, so the screen is not shared.";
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
      status.textContent = `The session is over (${e.reason}). Nothing is shared any more. You can close this page.`;
      prompts.replaceChildren();
      chat.hidden = true;
      endBtn.hidden = true;
      renderBanner();
      break;
  }
});

const form = el("form", { id: "join" });
const code = el("input", { id: "code", name: "code", type: "text", inputMode: "numeric", autocomplete: "off", required: true });
const go = el("button", { type: "submit", class: "primary", textContent: "Continue" });
form.append(el("label", { htmlFor: "code" }, "Enter the code from your technician "), code, " ", go);
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  go.disabled = true;
  status.textContent = "Joining...";
  try {
    const { technician } = await ep.join(code.value);
    form.hidden = true;
    status.textContent = `Connecting you with ${technician.displayName}. Nothing is shared until you say so.`;
    await ep.connect();
    chat.hidden = false;
    endBtn.hidden = false;
  } catch (err) {
    status.textContent = err instanceof JoinFailure ? err.message : "Something went wrong. Try again.";
    go.disabled = false;
  }
});

app.append(el("h1", {}, "Get help from IT"), form, status, prompts, chat, endBtn);
