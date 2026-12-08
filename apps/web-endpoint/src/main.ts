import type { Permissions } from "@t-assistance/protocol";

/**
 * View-only web endpoint: the no-install fallback an employee opens in a
 * desktop browser. STUB: renders the code form only.
 *
 * TODO, in this order:
 *  1. POST /sessions/join with the code; show the technician's verified name.
 *  2. Ask the employee to approve. Only on approval call
 *     navigator.mediaDevices.getDisplayMedia() (the browser shows its own picker).
 *  3. Open /signal, send "consent", then offer the screen track over WebRTC.
 *  4. Keep a visible "your screen is being shared" banner with a Stop button
 *     for the whole session; stop all tracks when the session ends.
 */
export const WEB_PERMISSIONS: Permissions = {
  view: true,
  control: false, // browsers offer no way to control the device
  fileTransfer: false,
  clipboard: false,
};

const app = document.getElementById("app");
if (!app) throw new Error("Missing #app element");

app.innerHTML = `
  <h1>Get help from IT</h1>
  <form id="join">
    <label for="code">Enter the code from your technician</label>
    <input id="code" name="code" inputmode="numeric" autocomplete="off" required />
    <button type="submit">Continue</button>
  </form>
  <p id="status" role="status"></p>
`;

document.getElementById("join")?.addEventListener("submit", (event) => {
  event.preventDefault();
  const status = document.getElementById("status");
  if (status) status.textContent = "Joining a session is not implemented in this scaffold.";
});
