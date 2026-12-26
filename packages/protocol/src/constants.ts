import type { Capability, OpName } from "./index.js";

/** 2 adds the Talio HTTP transport envelopes and the optional VerifiedTechnician account and company. A server sends those two only to endpoints that joined with protocol 2. */
export const PROTOCOL_VERSION = 2;
/**
 * 3 adds screen view and control, the file manager, system information sections, the registry, unattended
 * company computers and the elevated capability (docs/design/v2-complete.md). PROTOCOL_VERSION stays 2 until an
 * agent or endpoint implements protocol 3 and joins with it; servers accept both.
 */
export const PROTOCOL_V3 = 3;
/** Domain separator of the device key's signature over a commit (unattended sessions, design D4). */
export const DEVICE_COMMIT_DOMAIN = "tassist-device-commit-v1\n";
export const DEVICE_ENROL_DOMAIN = "tassist-device-enrol-v1\n";
/** Domain separator of a device request proof (design D4). */
export const DEVICE_PROOF_DOMAIN = "tassist-device-v1\n";

/** Exactly the names in design section 7. */
export const AUDIT_EVENT_TYPES = [
  "auth_login_succeeded",
  "auth_login_failed",
  "auth_dev_login",
  "auth_logout",
  "session_created",
  "join_code_failed",
  "join_rate_limited",
  "join_bruteforce_suspected",
  "endpoint_joined",
  "ws_auth_failed",
  "participant_approval_requested",
  "consent_granted",
  "consent_declined",
  "consent_requested",
  "consent_changed",
  "sas_confirmed",
  "sas_mismatch",
  "participant_invited",
  "invitation_accepted",
  "invitation_declined",
  "invitation_revoked",
  "invitation_expired",
  "participant_joined",
  "participant_left",
  "participant_removed",
  "ownership_transferred",
  "sysinfo_read_authorized",
  "sysinfo_read_denied",
  "shell_command_authorized",
  "shell_command_denied",
  "shell_command_finished",
  "file_push_authorized",
  "file_push_denied",
  "file_push_finished",
  "file_pull_authorized",
  "file_pull_denied",
  "file_pull_finished",
  "chat_message",
  "session_ended",
  "session_expired",
  "audit_read",
  "server_started",
  // ---- protocol 3 (design section 8) ----
  "screen_view_authorized",
  "screen_view_denied",
  "screen_view_finished",
  "control_authorized",
  "control_denied",
  "control_finished",
  "sysinfo_section_authorized",
  "sysinfo_section_denied",
  "file_list_authorized",
  "file_list_denied",
  "file_rename_authorized",
  "file_rename_denied",
  "file_rename_finished",
  "file_mkdir_authorized",
  "file_mkdir_denied",
  "file_mkdir_finished",
  "file_delete_authorized",
  "file_delete_denied",
  "file_delete_finished",
  "registry_read_authorized",
  "registry_read_denied",
  "registry_write_authorized",
  "registry_write_denied",
  "registry_write_finished",
  "registry_import_authorized",
  "registry_import_finished",
  "elevated_op",
  "device_enrolled",
  "device_enrol_failed",
  "asset_approved",
  "asset_disabled",
  "asset_enabled",
  "asset_removed",
  "asset_removed_offline",
  "asset_updated",
  "device_proof_failed",
  "asset_jump_requested",
  "unattended_session_started",
  "unattended_session_refused",
  "ended_by_person",
  "device_key_verified",
  "device_key_pin_changed",
  "installer_created",
  "installer_revoked",
  "group_saved",
  "group_deleted",
  "grants_changed",
  "policy_changed",
  "help_requested",
  "queue_accepted",
  "queue_declined",
  "queue_transferred",
  "queue_expired",
  "invitation_emailed",
  "invitation_copied",
  "audit_exported",
  "seal_test_sent",
  "help_lookup",
  // ---- ways to help, W1b (design v2-ways-to-help section 8) ----
  "link_emailed",
  "link_opened",
  "link_join_failed",
  "link_revoked",
  "session_started",
  "endpoint_rejected",
  // ---- help redesign M2 (design help-redesign.md section 7) ----
  "code_copied",
  "code_link_copied",
  "code_expiry_changed",
] as const;

/** The single source for which capability an operation needs (used by the agent and both servers). */
export const OP_CAPABILITY: Readonly<Record<OpName, Capability>> = {
  "sysinfo.get": "sysinfo",
  "sysinfo.section": "sysinfo",
  "registry.read": "sysinfo",
  "shell.exec": "shell",
  "file.push": "files_push",
  "file.pull": "files_pull",
  "fs.list": "files_pull",
  "fs.rename": "files_manage",
  "fs.mkdir": "files_manage",
  "fs.delete": "files_manage",
  "registry.write": "registry_write",
  "registry.import": "registry_write",
  "screen.view": "view",
  "input.control": "control",
  chat: "chat",
};

/**
 * Every capability an operation needs at once: its own, plus "view" for input.control and "elevated" when the
 * operation asks to run as administrator (design 4.3 items 2 and 3).
 */
export function requiredCapabilities(op: OpName, elevated?: boolean): Capability[] {
  const caps: Capability[] = [OP_CAPABILITY[op]];
  if (op === "input.control") caps.push("view");
  if (elevated === true) caps.push("elevated");
  return caps;
}


export type OpShapeResult =
  | { ok: true; required: Capability[] }
  | { ok: false; reason: "unknown_op" | "summary_mismatch" | "capability_mismatch" | "elevated_is_a_flag" };

/**
 * The checks every server runs on an `op_authorize` before looking anything up (review L1): the op is known, the
 * summary describes the same op, and the capability is exactly `OP_CAPABILITY[op]`. A server that has no row for the
 * op yet MUST still answer `not_implemented` and write an audit record; it must never index its own table with an
 * unchecked op name.
 */
export function checkOpShape(msg: {
  op: string;
  capability: string;
  summary: { op: string };
  elevated?: boolean;
}): OpShapeResult {
  if (!Object.hasOwn(OP_CAPABILITY, msg.op)) return { ok: false, reason: "unknown_op" };
  const op = msg.op as OpName;
  if (msg.summary.op !== op) return { ok: false, reason: "summary_mismatch" };
  if (msg.capability === "elevated") return { ok: false, reason: "elevated_is_a_flag" };
  if (msg.capability !== OP_CAPABILITY[op]) return { ok: false, reason: "capability_mismatch" };
  return { ok: true, required: requiredCapabilities(op, msg.elevated) };
}
