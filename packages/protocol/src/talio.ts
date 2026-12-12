import { z } from "zod";
import type { ClientToServer, ServerToClient } from "./index.js";
import { ClientToServerSchema, DeviceKeySchema, EndpointInfoSchema, ServerToClientSchema, VerifiedTechnicianSchema, CapabilityListSchema } from "./schemas.js";
import { LIMITS } from "./limits.js";

/**
 * The HTTP envelopes of the Talio transport (protocol 2; docs/t-assistance-integration.md section 5). The messages inside are the
 * unchanged ClientToServer and ServerToClient messages.
 */
const so = z.strictObject;

export const TaJoinRequestSchema = so({
  code: z.string().min(1).max(32),
  tenant: z.string().regex(/^[A-Za-z2-7]{16}$/),
  /** 2 for protocol 2 agents; 3 for agents that speak protocol 3 (design D13). */
  protocol: z.union([z.literal(2), z.literal(3)]),
  endpoint: EndpointInfoSchema,
  deviceKey: DeviceKeySchema,
});
export const TaJoinResponseSchema = so({
  sessionId: z.string().min(1).max(LIMITS.idChars),
  endpointToken: z.string().min(1).max(LIMITS.tokenChars),
  technician: VerifiedTechnicianSchema,
  requested: CapabilityListSchema,
  protocol: z.number().int(),
  pollUrl: z.string().url(),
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
});
export type HelpLookupRequest = z.infer<typeof HelpLookupRequestSchema>;
export type HelpLookupResponse = z.infer<typeof HelpLookupResponseSchema>;

export type TaJoinRequest = z.infer<typeof TaJoinRequestSchema>;
export type TaPollResponse = { msgs: Array<{ id: number; msg: ServerToClient }>; next: number; live: boolean };
export type TaSendRequest = { msgs: ClientToServer[] };
