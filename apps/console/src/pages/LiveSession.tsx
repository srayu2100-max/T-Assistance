interface Props {
  sessionId: string;
  onEnd(): void;
}

/** STUB: remote screen, session tools, granted permissions and chat. */
export function LiveSession({ sessionId, onEnd }: Props) {
  // TODO: open /signal, wait for the endpoint's consent, create the
  // RTCPeerConnection (see ../rtc/peer.ts), attach the remote video track,
  // send InputEvent messages on the "input" data channel only while the
  // employee has granted control.
  return (
    <main>
      <h1>Live session</h1>
      <p>Session {sessionId}</p>
      <video autoPlay playsInline muted style={{ width: "100%", background: "#0b1220", minHeight: 360 }} />
      <button type="button" onClick={onEnd}>
        End session
      </button>
    </main>
  );
}
