import type { ToolState } from "../lib/capabilities";

export function Locked({ state }: { state: ToolState }) {
  if (state.enabled) return null;
  return <div className="banner warn">{state.reason}</div>;
}
