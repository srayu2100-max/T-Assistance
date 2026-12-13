/** All numeric limits in one place (design section 6.9 and the per-feature items). */
export const LIMITS = {
  // request and message sizes
  jsonBodyBytes: 64 * 1024,
  wsMaxPayloadBytes: 64 * 1024,
  ctlMessageBytes: 64 * 1024,
  sdpBytes: 16 * 1024,
  iceCandidateChars: 2048,
  iceCandidatesPerPair: 50,

  // strings
  chatChars: 2000,
  displayNameChars: 200,
  pathChars: 4096,
  idChars: 128,
  tokenChars: 256,
  shortTextChars: 200,
  commandBytes: 8 * 1024,
  commandRedactedChars: 2000,
  auditFieldChars: 2000,
  fileNameBytes: 200,

  // sessions
  maxLiveSessions: 500,
  maxActiveSessionsPerUser: 5,
  maxParticipants: 4,
  /** Total participant entries a session may ever hold (live and gone), equal to the SessionSchema cap. */
  maxParticipantEntries: 16,
  /** Ended sessions kept for the 24 h read-back window; the oldest are evicted beyond this. */
  maxRetainedEndedSessions: 5000,
  /** Sessions one technician may create per minute. */
  sessionCreatesPerMinute: 10,
  /**
   * Commit/offer rounds the employee's side answers per participant (review N1). Every round gives a man in the
   * middle one fresh chance of a 6-digit collision (1 in 1 000 000), so UNCONFIRMED rounds are rationed (a correctly typed code refills the budget, review V1): at most
   * sasRoundsPerWindow in any sasRoundWindowSeconds, sasRoundsPerSession in all, sasRoundMinGapMs apart.
   * Worst case per streak of unconfirmed rounds: sasRoundsPerSession x 1e-6 = 3e-6. Going over is treated as a suspected interception.
   */
  sasRoundMinGapMs: 2000,
  sasRoundsPerWindow: 3,
  sasRoundWindowSeconds: 300,
  sasRoundsPerSession: 3,
  /** SAS mismatches for one participant before the participant is removed. */
  sasMismatchesBeforeRemoval: 2,
  maxPendingInvitations: 3,
  invitationTtlSeconds: 15 * 60,
  codeDigits: 9,
  defaultCodeTtlSeconds: 600,
  maxCodeTtlSeconds: 900,
  defaultSessionMaxHours: 8,
  idleTimeoutMinutes: 60,
  consoleTokenAbsoluteHours: 8,
  consoleTokenIdleMinutes: 30,
  wsTicketTtlSeconds: 30,
  turnCredentialTtlSeconds: 600,
  endpointReconnectGraceSeconds: 30,
  maxDirectoryResults: 20,
  maxAuditPageSize: 500,

  // rate limits
  joinFailuresPerIp: 10,
  joinFailureWindowSeconds: 15 * 60,
  joinFailuresGlobalPerMinute: 200,
  joinGlobalLockoutSeconds: 60,
  // help.lookup shares the join failure windows above (design v2-ways-to-help D-W1, item 54). SUCCESSFUL lookups have their own
  // per-IP window (review M2): at most helpLookupSuccessPerIp in helpLookupSuccessWindowSeconds, then 429.
  helpLookupSuccessPerIp: 30,
  helpLookupSuccessWindowSeconds: 15 * 60,
  /** Help redesign (D-H3, item 67): logo requests that fail share one global window of their own; they never touch the join windows. */
  helpLogoFailuresGlobalPerMinute: 120,
  /** The hotel's logo (Talio's saveLogo): the data URL is at most this many characters, each side at most this many pixels. */
  logoMaxDataChars: 140000,
  logoMaxSide: 420,
  /** Way 2 (W2) values, fixed here so the agent and the function agree: e-mailed link life (minutes), its range, links per session. */
  linkTtlMinDefault: 60,
  linkTtlMinMax: 240,
  linkTtlMinMin: 15,
  helpLinkTtlMin: 15,
  linksPerSession: 5,
  /** A link join waits for the technician's Start this many minutes, then the session expires (D-W7). */
  startTimeoutMin: 10,
  joinTicketBytes: 512,
  usedLinksKept: 50,
  /** Per participant and per kind (commit_request, offer): 1 every signalRoundIntervalMs, burst signalRoundBurst. */
  signalRoundIntervalMs: 2000,
  signalRoundBurst: 2,
  wsMessagesPerSecond: 50,
  wsBurst: 100,
  wsInvalidMessagesBeforeClose: 10,
  opAuthorizePerWindow: 20,
  opAuthorizeWindowSeconds: 10,
  sysinfoMinIntervalSeconds: 5,
  heartbeatIntervalSeconds: 15,
  helloTimeoutSeconds: 10,
  sweepIntervalSeconds: 60,
  maxMapEntries: 10_000,

  // agent: authorisation wait
  opAuthorizeTimeoutMs: 5000,
  agentSignalLossSeconds: 30,

  // shell
  shellDefaultTimeoutMs: 60_000,
  shellMaxTimeoutMs: 300_000,
  shellKillGraceMs: 5000,
  shellOutputCapBytes: 1024 * 1024,
  shellOutputMessageBytes: 16 * 1024,
  shellPerParticipant: 1,
  shellPerAgent: 2,
  shellPerMinutePerParticipant: 30,

  // files
  fileChunkBytes: 16 * 1024,
  fileBufferHighWater: 1024 * 1024,
  fileBufferLowWater: 256 * 1024,
  defaultMaxFileBytes: 100 * 1024 * 1024,
  hardMaxFileBytes: 1024 * 1024 * 1024,
  transfersPerAgent: 2,
  transfersPerParticipantPerDirection: 1,
  collisionSuffixMax: 99,

  // ---- protocol 3 (design 3.3) ----
  // screen
  screenMaxFps: 30,
  screenDefaultFps: 15,
  screenMaxWidth: 3840,
  screenDefaultWidth: 1920,
  /** A frame is split into chunks of at most this many payload bytes. */
  screenChunkBytes: 60 * 1024,
  screenBufferHighWater: 2 * 1024 * 1024,
  screenBufferLowWater: 512 * 1024,
  screenKeyframeIntervalS: 5,
  screenMaxFrameBytes: 4 * 1024 * 1024,
  // input
  inputEventsPerSecond: 250,
  inputBurst: 500,
  inputTextChars: 64,
  // helper
  helperStartTimeoutMs: 10_000,
  helperRestartsPerSession: 3,
  bannerConfirmTimeoutMs: 3_000,
  // Count limits below bound a WHOLE listing; one message is bounded by bytes (packJsonParts in paging.ts).
  // file manager
  fsListMaxEntries: 5_000,
  fsListPartEntries: 500,
  fsOpsPerMinute: 60,
  // system information
  sysinfoSectionMaxRows: 5_000,
  sysinfoPartRows: 500,
  sysinfoSectionMinIntervalS: 2,
  sysinfoCollectorTimeoutMs: 30_000,
  eventMessageChars: 300,
  // registry
  regPathChars: 1024,
  regDataChars: 16_384,
  regListMaxKeys: 2_000,
  regListMaxValues: 1_000,
  regWritesPerMinute: 30,
  regImportMaxBytes: 1024 * 1024,
  regImportMaxChanges: 2_000,
  regBackupDays: 90,
  // unattended and devices
  unattendedAskTimeoutS: 60,
  presenceIdleMinutes: 10,
  deviceHeartbeatMinutes: 15,
  deviceOnlineGraceMinutes: 16,
  enrolmentMaxDays: 7,
  helpRequestChars: 500,
  queueItemTtlHours: 8,
} as const;

export const SAS_DOMAIN = "tassist-sas-v1\n";
/** Domain separator for the commit-before-reveal hash over the endpoint's DTLS fingerprint. */
export const SAS_COMMIT_DOMAIN = "tassist-sas-commit-v1\n";
export const HELLO_PROOF_DOMAIN = "tassist-hello-v1\n";
