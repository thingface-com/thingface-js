/** Frame types of the browser leg (§5, §12.1). The device leg's own types are unknown here, and ignored (P7). Constants of a
 * module, and not of an object: the build puts the numbers in their places. */
export const DATA = 0x20;
export const ACK = 0x21;
/** The direct channel's negotiation (§13p): whole on this leg, whatever its size. */
export const RTC = 0x2c;
export const GOAWAY = 0x51;
export const WELCOME = 0x70;
export const EVENT = 0x71;
export const TOKEN = 0x72;
export const PING = 0x73;
export const PONG = 0x74;
export const ERROR = 0x7f;
