/**
 * The numbers of v1.ts, apart from it: the build writes a number of another module where it is used, and one of the file
 * itself as a variable, which costs about 150 B of the ceiling (`npm run size`).
 */

// TLVs of the browser leg (spec §4.1); the frame types and flags come from the receiver (rx.ts).
export const TLV_MAX_RX_FRAME = 0x20;
export const TLV_MAX_RX_MSG = 0x21;
export const TLV_MAX_TX_MSG = 0x23;
export const TLV_BUNDLE_HASH = 0x30;
export const TLV_PING_INTERVAL_S = 0x51;
export const TLV_PONG_TIMEOUT_S = 0x52;
export const TLV_ROLE = 0x60;
export const TLV_USER_PSEUDONYM = 0x61;
export const TLV_REASON = 0x64;
export const TLV_ACK_LEVEL = 0x71;
export const TLV_ERROR_CODE = 0x72;
export const TLV_RETRY_AFTER_MS = 0x73;
export const TLV_RECONNECT_WITHIN_MS = 0x75;
export const TLV_CAN_SEND = 0x77;
export const TLV_PRESENCE = 0x78;
export const TLV_SINCE_MS = 0x79;
export const TLV_EVENT_KIND = 0x7a;
export const TLV_PROTO_RANGE = 0x7b;
export const TLV_TOKEN_VALUE = 0x7c;
export const TLV_SERVER_TIME_MS = 0x03;
export const TLV_LAST_STATE_AT_MS = 0x7d;
export const TLV_LAST_STATE = 0x7e;
export const TLV_LAST_STATE_FLAGS = 0x7f;
export const TLV_APP_DEVICES = 0x83;
export const TLV_RTC_CAPS = 0xc9;

/** Until WELCOME carries the device's limits: the smallest the SDK accepts (spec §7.4). */
export const DEFAULT_MAX_FRAME = 1024;
export const DEFAULT_MAX_MSG = 4096;
export const REQUEST_TIMEOUT_MS = 10_000;
export const FIRST_RETRY_MS = 2_000;
export const RETRY_CEIL_MS = 120_000;
/** A connection that lasted this long was healthy: the backoff starts over (mirror of D9). */
export const HEALTHY_MS = 60_000;
/** A session refused at the device's limit (4429 `session_limit`): the refusal comes well before UP_MS, and a page that
 * was up tries again for LIMIT_MS, past the PONG_TIMEOUT_S of its old connection. */
export const UP_MS = 5_000;
export const LIMIT_MS = 120_000;
/** A RETRY_AFTER_MS older than this no longer holds the next reconnection. */
export const RETRY_AFTER_TTL_MS = 60_000;
/** What the device sent before the page listened, kept for the first listener: the newest, up to this (proposal). */
export const EARLY_MAX_BYTES = 64 * 1024;
/** How long after the open the lib waits for the WELCOME before taking the relay for one of the F0 (proposal). */
export const WELCOME_WAIT_MS = 1_000;
/** Keepalive defaults, when the WELCOME does not bring PING_INTERVAL_S and PONG_TIMEOUT_S (§12.1). */
export const PING_INTERVAL_S = 30;
export const PONG_TIMEOUT_S = 75;
/** The token lives 300 s; the lib renews it every ~4 min (scope §7.3, proposal), counted from when it was asked. */
export const TOKEN_RENEW_MS = 240_000;
/** The soonest a renewal comes after the open (or the last renewal), when the token is already older than 4 min. */
export const TOKEN_RENEW_MIN_MS = 5_000;
/** How long the lib waits for the portal's port and for each token, saying hello again every second (proposal). */
export const PORT_WAIT_MS = 10_000;
/** A tab hidden this long closes, and opens again as it is shown (scope §7.5, proposal). */
export const HIDDEN_MS = 300_000;
/** How long the lib waits for the portal's answer to each `devui:storage` (proposal). */
export const STORAGE_WAIT_MS = 5_000;
/** The longest key of `s.storage` (UTF-16 code units; the portal checks the same). */
export const MAX_KEY = 256;
/** How long the lib waits for the portal's answer to each `devui:db` (the cloud's own deadline is 5 s, §13k.3). */
export const DB_WAIT_MS = 10_000;
/** A deadline's timer that fires this late found the page stopped (proposal of 21/12/2026): the app's process frozen by
 * the system, a page the browser froze, the device asleep. The throttling of a hidden tab (timers aligned to 1 s) stays
 * under it. */
export const STALL_MS = 2_000;
/** What a deadline still gets once the page runs again after a stop, or is shown again (proposal of 21/12/2026): an
 * answer already on its way (in the socket, in the host) comes in it. */
export const GRACE_MS = 3_000;
/** How many late timers a deadline forgives (proposal of 21/12/2026): one stop is the frozen app; the rest bounds a
 * hidden tab whose browser keeps every timer a minute late (Chrome's intensive throttling), which would otherwise never
 * fail. The page shown again or resumed still gives its grace. */
export const MAX_STALLS = 3;
/** The least time between two cuts of the backoff by `online` or by the page shown again (proposal of 22/12/2026). */
export const CUT_GAP_MS = 10_000;
