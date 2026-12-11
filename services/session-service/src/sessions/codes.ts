import { createHash, randomInt } from "node:crypto";
import { LIMITS } from "@t-assistance/protocol";

/** 9 digits from crypto.randomInt, never from Math.random. */
export function generateCode(): string {
  let s = "";
  for (let i = 0; i < LIMITS.codeDigits; i++) s += String(randomInt(0, 10));
  return s;
}

/** "123 456 789" for display. */
export function formatCode(code: string): string {
  return code.replace(/(\d{3})(?=\d)/g, "$1 ").trim();
}

/** Strip spaces and dashes. Returns null unless exactly 9 digits remain. */
export function normalizeCode(input: string): string | null {
  const stripped = input.replace(/[\s-]/g, "");
  return /^\d{9}$/.test(stripped) ? stripped : null;
}

export function hashCode(code: string): string {
  return createHash("sha256").update("tassist-code-v1\n" + code).digest("hex");
}
