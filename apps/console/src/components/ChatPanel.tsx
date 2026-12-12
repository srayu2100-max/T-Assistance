import { useEffect, useState } from "react";
import { LIMITS } from "@t-assistance/protocol";
import type { AgentClient } from "@t-assistance/rtc-client";
import type { ToolState } from "../lib/capabilities";
import { Locked } from "./Locked";

interface Msg {
  from: "me" | "employee" | "system";
  text: string;
}

export function ChatPanel({ client, state }: { client: AgentClient; state: ToolState }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  useEffect(() => {
    const offChat = client.onChat((t) => setMsgs((m) => [...m, { from: "employee", text: t }]));
    const offError = client.onError((e) => setMsgs((m) => [...m, { from: "system", text: `Not delivered: ${e.code}` }]));
    return () => {
      offChat();
      offError();
    };
  }, [client]);
  const send = () => {
    const t = text.trim();
    if (!t) return;
    try {
      client.chat(t);
      setMsgs((m) => [...m, { from: "me", text: t }]);
      setText("");
    } catch {
      setMsgs((m) => [...m, { from: "system", text: "Not sent: the connection is closed" }]);
    }
  };
  return (
    <div>
      <Locked state={state} />
      <div style={{ minHeight: 160, maxHeight: 320, overflow: "auto" }} aria-label="Messages">
        {msgs.map((m, i) => (
          <div key={i} style={{ textAlign: m.from === "me" ? "right" : "left", margin: "4px 0" }}>
            <span className={m.from === "system" ? "muted" : undefined}>{m.from === "employee" ? "Employee: " : ""}{m.text}</span>
          </div>
        ))}
      </div>
      <div className="row">
        <input style={{ flex: 1 }} value={text} maxLength={LIMITS.chatChars} aria-label="Message" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && send()} />
        <button type="button" className="primary" disabled={!state.enabled || !text.trim()} onClick={send}>
          Send
        </button>
      </div>
    </div>
  );
}
