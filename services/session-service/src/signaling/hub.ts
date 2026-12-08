import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import type { SignalMessage } from "@t-assistance/protocol";
import type { AuditLog } from "../audit/log.js";
import type { SessionStore } from "../sessions/store.js";

/**
 * Signaling hub: relays WebRTC offers, answers and ICE candidates between the
 * technician console and the endpoint of one session. It never carries media.
 *
 * STUB. Connections are accepted and then closed with "not implemented".
 *
 * TODO:
 *  - authenticate the "hello" message (technician token or endpoint token)
 *  - pair exactly one technician and one endpoint per session
 *  - refuse to relay offer/answer/ice until a "consent" message with granted
 *    permissions has arrived from the endpoint
 *  - sign DTLS fingerprints so a relay cannot sit in the middle
 *  - write audit events for consent, permission changes and session end
 */
export function attachSignalingHub(server: Server, _store: SessionStore, _audit: AuditLog): void {
  const wss = new WebSocketServer({ server, path: "/signal" });

  wss.on("connection", (socket) => {
    const reply: SignalMessage = {
      type: "error",
      code: "not_implemented",
      message: "Signaling is not implemented yet.",
    };
    socket.send(JSON.stringify(reply));
    socket.close(1011, "not implemented");
  });
}
