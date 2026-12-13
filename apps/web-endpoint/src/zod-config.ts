import { config } from "zod";

// The page runs under a strict CSP without unsafe-eval: zod must not probe for `new Function` (the caught probe still raises a securitypolicyviolation event).
// This module is imported first by main.ts so the setting is in place before any schema is built.
config({ jitless: true });
