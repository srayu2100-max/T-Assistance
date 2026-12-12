# Review of milestone P0 (protocol 3), branch `feature/v2-p0`, commits 2fbe6ea..7b28cc8

Reviewer: advisor, the author of `v2-complete.md`. Date: 12 Dec 2026. This review is read-only: this file is my only change.
I made no change to code or git state.

## What I ran

| Check | Result |
| --- | --- |
| `npm run typecheck` | exit 0 (all workspaces) |
| `npx vitest run` | **37 files, 726 tests, all passed** (73 s) |
| Size probe (a throwaway script in `/tmp`) | Realistic messages that the schemas accept exceed the 64 KiB ctl cap (M1) |
| Talio consumers of the vendored protocol (read only) | `SAS_GATED` and `OP_TABLE[msg.op]` change behaviour on re-vendor (M2, L1) |

## Verdict

**Ready after fixes.**
- The protocol work is faithful to design §3 and well tested:
  - the types and schemas (strict, bounded);
  - the limits, with exactly the §3.3 values;
  - the screen framing (20-byte big-endian header, every refusal in §3.4, and an assembler that handles wrap, loss,
    out-of-order and size caps);
  - the input schema and the key allow-list (no Meta; `touch` removed; text NFC-normalised with control and bidi
    characters refused);
  - the device envelopes, the policy schema, and the signed strings (domain-separated, with newline injection refused);
  - `OP_CAPABILITY` and `requiredCapabilities`;
  - every §8 audit name, present once;
  - the protocol 2 clipping, tested against a copy of the old strict schema (checklist 45).
- There are two Medium items. Both are cheap and belong in P0, because P0 is the contract every later milestone builds on.

| Severity | Count |
| --- | --- |
| Critical / High | 0 |
| Medium | 2 |
| Low | 6 |
| Info | 2 |

## Findings

### Medium

**M1. Paged ctl events are bounded by count, not by bytes; realistic pages exceed the 64 KiB ctl cap and are dropped**
- **Where:**
  - `packages/protocol/src/schemas.ts` `reg.list` (keys ≤ 2 000, values ≤ 1 000, no paging), `fs.list` (≤ 500
    entries) and `sysinfo.part` (≤ 500 rows);
  - `limits.ts` `regListMaxKeys`, `fsListPartEntries`, `sysinfoPartRows`;
  - receivers `packages/rtc-client/src/agent-client.ts:336` and `agents/node-agent/src/requests.ts:135`
    (`parseJsonText(…, LIMITS.ctlMessageBytes)`).
- **Failure scenario (measured):**
  - `reg.list` of a key with 2 000 ordinary subkey names (HKCR has more than that) is **74 KB**;
  - an `fs.list` part of 500 entries with ordinary Windows paths is **91 KB**;
  - a `sysinfo.part` of 500 rows of five columns is 62 KB, and wider rows are larger.

  All of these pass the schema, but the console refuses them before parsing ("message too large"). The Registry tree,
  large folders and the Programs tab would show nothing. This is an inconsistency in my design (§3.2/§3.3), which the
  worker implemented as written.
- **Required fix:**
  1. Add a pure helper `packJsonParts<T>(items: T[], envelope: (items: T[], seq, last) => object, maxBytes =
     LIMITS.ctlMessageBytes - 4096): object[]`, which splits by serialised UTF-8 size and never by count alone. A single
     item that cannot fit is replaced by a truncation marker.
  2. Give `reg.list` and `reg.search` paging: `seq` and `last`, like `fs.list`. Keep the count limits as upper bounds
     for the whole listing, not per message.
  3. Document in `limits.ts` that every sender MUST use the helper.
  4. Tests: a max-count listing with long names packs into several parts, each ≤ the cap, and each parses with
     `CtlEventSchema` after `parseJsonText`; a single 70 KB row becomes a truncation marker.

**M2. `SAS_GATED` now includes `view`; Talio's code uses it for two-step and for the web endpoint, and it will change behaviour on re-vendor**
- **Where:**
  - `packages/protocol/src/index.ts:48` (the new `SAS_GATED`);
  - Talio consumers: `supabase/functions/talio-tassist/handle.ts:196` (`needMfa` = "any SAS-gated capability"),
    `core/policy.ts:13` (`effectiveCaps` for both endpoint kinds) and `core/sessions.ts:426`.
- **Failure scenario:** when Talio re-vendors P0 (the first step of ME):
  - With `require_two_step` on (the default, O2), every **plain technician** creating a view-and-chat session now needs
    two-step. O2 was meant for senior actions only, so this is a regression for most helpdesk staff.
  - `effectiveCaps` hides `view` from web-endpoint participants until the SAS is confirmed, which changes the existing
    browser screen-share flow.

  The standalone service avoided this by switching to `SAS_GATED_V2` in `services/session-service/src/sessions/policy.ts`.
  Talio has no such change, and the design (my §4.4 wording "two-step if any requested capability is SAS-gated") invites
  the same mistake.
- **Required fix:**
  1. Export explicit, purpose-named lists from the protocol:
     - `MFA_GATED` (the senior capabilities: `sysinfo`, `shell`, `files_*`, `registry_write`, `elevated`, `control`);
     - `sasGatedFor(kind: EndpointKind, protocol: number)`, which returns `SAS_GATED_V2` for `web` and for protocol ≤ 2,
       and `SAS_GATED` for agents of protocol 3.
  2. Use these in the standalone service and the console, and record in the vendoring notes that Talio's `needMfa` and
     `effectiveCaps` MUST switch to them in the ME resync.
  3. Tests:
     - `MFA_GATED` excludes `view` and `chat`;
     - `sasGatedFor("web", 3)` excludes `view`;
     - `sasGatedFor("agent", 3)` includes `view` and `control`.

### Low

| # | Where | Problem / failure scenario | Required fix |
| --- | --- | --- | --- |
| L1 | Talio `core/sessions.ts:395` (`const entry = OP_TABLE[msg.op]`) vs the new `OpAuthorizeSchema` op enum (`schemas.ts`, 15 ops) | After re-vendoring, a protocol 3 agent's `op_authorize` for `screen.view` parses, `entry` is `undefined`, and `entry.cap` throws. `handle.ts` answers `ok:false, internal` with no audit record. It fails closed, but it is silent and unaudited. | In the ME resync, add the same guard as `services/session-service/src/sessions/manager.ts:935` (`not_implemented`, audited as denied) until each op's milestone adds its row. Better: add a shared `checkOpShape(msg)` in protocol (op ↔ summary.op ↔ `OP_CAPABILITY`) used by both servers. |
| L2 | `schemas.ts:715-716` `DeviceKeySchema` x/y = any 1–64 characters; `device.ts:161` builds the RFC 7638 JSON by string interpolation | Coordinates containing `"` make the canonical string ambiguous: `x='A","y":"B', y='C'` and `x='A', y='B","y":"C'` give the **same thumbprint**. Key import would refuse such keys, but the thumbprint is the pin and audit identity (D4), so it must not rely on that. | `x` and `y`: `z.string().regex(/^[A-Za-z0-9_-]{43}$/)` (P-256 coordinates are exactly 32 bytes); a test for the collision pair. |
| L3 | `schemas.ts` `regData` (number ≤ 2^53) | REG_QWORD values above 2^53 (common for bit masks and FILETIMEs) cannot be read or written exactly; they arrive rounded or are refused. | Carry QWORD as a decimal string (`/^\d{1,20}$/`, ≤ 2^64−1) and DWORD as a number ≤ 2^32−1; tests. |
| L4 | `screen.ts:356-357` | While waiting for a keyframe, every H.264 delta frame returns `needKeyframe: true`, which is up to 30 a second. A console that forwards each one floods `screen.keyframe` to the agent. | Document that the console MUST debounce (at most 1 request per 500 ms), or make the assembler report `needKeyframe` only on the transition; a test either way. |
| L5 | `invite-text.ts:30-33`, `:68-79`, `:150`, `:12` | The template is the long one and supports the `agentDownloadUrl` (GitHub) link, but the **owner has since decided**: a short e-mail (code and link, plus 3–4 install steps) and **Talio download URLs only** (`talioenterprisesuite.cloud/download/…`), never GitHub. `safeUrl` also accepts any https host. Only `en` and `th` exist, while Talio has `la`, `fr` and `zh` too. | In ME: shorten the template, remove `agentDownloadUrl`, restrict URLs to the configured Talio origin (`allowedOrigin` input; refuse other hosts), add `la`, `fr` and `zh`, and update `v2-complete.md` D16 and Q6 (Q6 becomes moot). Keep the safety line and "the link never carries the code". |
| L6 | `invite-text.ts:77` | The "code not in URL" check looks for the 9 ungrouped digits only; `123%20456%20789` or `123-456-789` in a URL passes. Low because the server builds the URLs. | Also refuse the grouped and URL-encoded forms (strip non-digits from the URL path, query and fragment, then search). |

### Info

- `screen.ts:177` lets the header's `display` be 0–255, while the ctl schemas cap `display` at 0–63. It is harmless, but
  pick one bound (63) for consistency.
- `DevicePolicySchema.hours` does not check `from < to`, and windows across midnight are undefined. State that overnight
  windows are two entries, and refuse `from >= to`.

## Checked and found sound

- **Capabilities:**
  - `CapabilitySchema` equals `ALL_CAPABILITIES` (tested);
  - lists go to `.max(10)`;
  - `capsForProtocol` keeps order;
  - the old strict schema refuses the unclipped list and accepts the clipped one, so clipping is what protects v2
    agents.
- **`op_authorize`:**
  - `elevated` can never be the capability, only the flag;
  - `requiredCapabilities` adds `view` for `input.control` and `elevated` when asked;
  - every summary variant parses;
  - the registry audit fields are length-limited (`oldShown` and `newShown` ≤ 200).
- **Signalling:**
  - `deviceSig` is exactly 86 base64url characters (64-byte P1363) in both directions;
  - `sas_result.via` is limited to `typed` | `device_key`;
  - `Session.kind`, `assetId` and `presence` are optional, so old snapshots parse.
- **Signed strings:**
  - `tassist-device-v1` and `tassist-device-commit-v1` are distinct from `tassist-http-v2` and the SAS domains;
  - a newline in a signed field is refused;
  - a real ECDSA signature over the commit string verifies, and any field change breaks it (tested).
- **Screen framing:**
  - offsets match §3.4;
  - refusals: wrong magic, version, flags or codec; size 0 or above 8192; chunk index ≥ 69; payload above 60 KiB;
    reassembly above 4 MiB;
  - `decodeScreenChunk` never throws, and malformed chunks do not disturb a frame in progress.
- **Input:**
  - integer ranges;
  - an allow-list of 112 codes with no `MetaLeft`/`MetaRight` (D10);
  - a 1 KiB JSON cap before parsing;
  - `special` is limited to `ctrl_alt_del` (the agent must still enforce unattended + SYSTEM; M1-A).
- **Device envelopes:**
  - the enrolment token is 43 base64url characters;
  - protocol 3 only, Windows and macOS only;
  - there is no hidden mode in `whenPresent`;
  - the mailbox holds ≤ 50 messages with positive ids;
  - the refusal reasons include `local_cap`.
- **Audit names:** every §8 name exists once (tested).
- **Compatibility:**
  - `PROTOCOL_VERSION` stays 2 until an endpoint speaks 3;
  - the standalone service answers `not_implemented` for protocol 3 ops and for `elevated`, and uses `SAS_GATED_V2`;
  - the console and the terminal UI compile against the wider union without offering new capabilities.
