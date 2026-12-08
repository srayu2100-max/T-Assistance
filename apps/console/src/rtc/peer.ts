import type { SignalMessage } from "@t-assistance/protocol";

export interface PeerOptions {
  iceServers: RTCIceServer[];
  send(message: SignalMessage): void;
  onRemoteStream(stream: MediaStream): void;
}

/**
 * STUB: technician side of the WebRTC connection.
 * TODO: create the peer connection, the "input", "control", "files" and
 * "chat" data channels, handle offer/answer/ice and ICE restarts.
 */
export function createTechnicianPeer(_options: PeerOptions): never {
  throw new Error("createTechnicianPeer is not implemented yet");
}
