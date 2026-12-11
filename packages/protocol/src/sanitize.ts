import { LIMITS } from "./limits.js";

// ESC sequences: CSI (ESC [ ... final), OSC (ESC ] ... BEL | ESC \), DCS/SOS/PM/APC strings,
// and two-character escapes.
const ESC_SEQ =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]|\x1b./gs;
// C0 (except \n), DEL, C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g;
// Bidi controls and other invisible formatting that can disguise text.
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// For logs we escape a wider set so nothing invisible survives.
// eslint-disable-next-line no-control-regex
const LOG_ESCAPE = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + "\u2026";
}

/**
 * For the employee's terminal and any text UI: strips ANSI/ESC sequences, C0/C1
 * control characters (except "\n") and bidi override characters, then caps the length.
 */
export function sanitizeForDisplay(input: string, max: number = LIMITS.chatChars): string {
  return truncate(String(input).replace(ESC_SEQ, "").replace(CONTROLS, "").replace(BIDI, ""), max);
}

/**
 * For audit and diagnostic logs: control characters, bidi and invisible
 * formatting characters are escaped as \uXXXX (visible, reversible), then capped.
 */
export function sanitizeForLog(input: string, max: number = LIMITS.auditFieldChars): string {
  const escaped = String(input).replace(
    LOG_ESCAPE,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  return truncate(escaped, max);
}

const REDACTED = "[REDACTED]";
const REDACTIONS: Array<[RegExp, string]> = [
  [/Authorization:\s*\S+(\s+\S+)?/gi, REDACTED],
  [/ConvertTo-SecureString\s+.*-AsPlainText/gi, REDACTED],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/(password|passwd|pwd|secret|token|apikey|api_key|key)\s*[=:]\s*\S+/gi, REDACTED],
  [/-(p|password|pass)\s+\S+/gi, REDACTED],
  // curl -u user:pass, --user user:pass, --proxy-user user:pass
  [/(\s(?:-u|--user|--proxy-user)[\s=]+)[^\s:]*:\S+/gi, `$1${REDACTED}`],
  // mysql -pSECRET (password glued to the flag; the spaced form is covered above)
  [/\b(mysql|mysqldump|mysqladmin|mariadb)(\s[^\n;|&]*?)\s-p\S+/gi, `$1$2 -p${REDACTED}`],
  // net user NAME PASSWORD /add (a following switch means there is no password)
  [/(\bnet1?\s+user\s+\S+\s+)(?!\/)\S+/gi, `$1${REDACTED}`],
  // a bare bearer token, with or without the header name
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  // PowerShell: $env:NAME = "value"
  [/\$env:\w+\s*=\s*("[^"]*"|'[^']*'|\S+)/gi, REDACTED],
];

/**
 * Removes likely secrets from a command line before it is logged (design 7.2),
 * then truncates to 2 000 characters. The unredacted SHA-256 is logged separately.
 */
export function redactCommand(command: string): string {
  let out = command;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return truncate(out, LIMITS.commandRedactedChars);
}
