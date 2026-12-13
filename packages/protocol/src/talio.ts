import { z } from "zod";
import type { ClientToServer, ServerToClient } from "./index.js";
import { ClientToServerSchema, DeviceKeySchema, EndpointInfoSchema, ServerToClientSchema, VerifiedTechnicianSchema, CapabilityListSchema } from "./schemas.js";
import { LIMITS } from "./limits.js";
import { LINK_RE } from "./download.js";

/**
 * The HTTP envelopes of the Talio transport (protocol 2; docs/t-assistance-integration.md section 5). The messages inside are the
 * unchanged ClientToServer and ServerToClient messages.
 */
const so = z.strictObject;

/**
 * Join over the Talio transport: exactly one of `code` (with the company's `tenant`) or `link` (no tenant: the one-time join
 * link token knows its session; design v2-ways-to-help D-W2). The design writes `protocol: 3` for a link join; the agent of this
 * branch speaks protocol 2 and says so (PROTOCOL_VERSION), so a link join accepts 2 or 3 and the server keeps that number.
 */
const joinCommon = { endpoint: EndpointInfoSchema, deviceKey: DeviceKeySchema };
export const TaJoinRequestSchema = z.union([
  so({
    code: z.string().min(1).max(32),
    tenant: z.string().regex(/^[A-Za-z2-7]{16}$/),
    /** 2 for protocol 2 agents; 3 for agents that speak protocol 3 (design D13). */
    protocol: z.union([z.literal(2), z.literal(3)]),
    ...joinCommon,
  }),
  so({ link: z.string().regex(LINK_RE), protocol: z.union([z.literal(2), z.literal(3)]), ...joinCommon }),
]);
export const TaJoinResponseSchema = so({
  sessionId: z.string().min(1).max(LIMITS.idChars),
  endpointToken: z.string().min(1).max(LIMITS.tokenChars),
  technician: VerifiedTechnicianSchema,
  requested: CapabilityListSchema,
  protocol: z.number().int(),
  pollUrl: z.string().url(),
  /** Link joins only (design 3.1): the agent saves `tenant` for a later code prompt; the technician's Start is awaited. */
  tenant: z.string().regex(/^[A-Za-z2-7]{16}$/).optional(),
  company: z.string().min(1).max(LIMITS.displayNameChars).optional(),
  awaitingStart: z.boolean().optional(),
});
export const TaPollRequestSchema = so({ after: z.number().int().nonnegative(), wait: z.boolean().optional() });
export const TaPollResponseSchema = so({
  msgs: z.array(so({ id: z.number().int().positive(), msg: ServerToClientSchema })).max(100),
  next: z.number().int().nonnegative(),
  live: z.boolean(),
});
export const TaSendRequestSchema = so({ msgs: z.array(ClientToServerSchema).max(20) });
export const TaSendResponseSchema = so({
  results: z.array(z.object({ ok: z.boolean(), code: z.string().optional(), message: z.string().optional(), result: z.unknown().optional() })),
});
/** The answer to an op_authorize travels in the send reply, as `results[i].result`. */
export const TaOpAuthorizeResponseSchema = so({ type: z.literal("op_authorized"), opId: z.string(), ok: z.boolean(), reason: z.string().optional() });

/**
 * Public, no auth (design v2-ways-to-help D-W1): the page on `/help` posts the code (in the BODY, never in an address) and
 * learns which company and technician it belongs to. It does not use the code up and returns nothing secret: the tenant key
 * is printed in every help link already. Failures answer one identical 404 and count like join failures.
 */
export const HelpLookupRequestSchema = so({ code: z.string().min(1).max(32) });
export const HelpLookupResponseSchema = so({
  tenant: z.string().regex(/^[A-Za-z2-7]{16}$/),
  company: z.string().min(1).max(LIMITS.displayNameChars),
  technician: so({ displayName: z.string().min(1).max(LIMITS.displayNameChars), account: z.string().max(LIMITS.displayNameChars).optional() }),
  /** W1b: the one-time help link `L` for this session (kind `help`, 15 minutes). The page sends it to /d/<L>. */
  link: z.string().regex(LINK_RE),
  linkExpiresAt: z.string().max(40),
});
/** Public: what a download page shows before the app is opened (design 3.1). Any failure is the same 404. */
export const LinkStatusRequestSchema = so({ link: z.string().regex(LINK_RE) });
export const LinkStatusResponseSchema = so({ valid: z.literal(true), company: z.string().min(1).max(LIMITS.displayNameChars), technicianName: z.string().min(1).max(LIMITS.displayNameChars), expiresAt: z.string().max(40) });
export type LinkStatusRequest = z.infer<typeof LinkStatusRequestSchema>;
export type LinkStatusResponse = z.infer<typeof LinkStatusResponseSchema>;
export type HelpLookupRequest = z.infer<typeof HelpLookupRequestSchema>;
export type HelpLookupResponse = z.infer<typeof HelpLookupResponseSchema>;

export type TaJoinRequest = z.infer<typeof TaJoinRequestSchema>;
export type TaPollResponse = { msgs: Array<{ id: number; msg: ServerToClient }>; next: number; live: boolean };
export type TaSendRequest = { msgs: ClientToServer[] };
