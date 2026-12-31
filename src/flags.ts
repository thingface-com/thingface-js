/** Flags (§3.1). E2E is reserved (D21) and refused; STATE comes from the device (D20, P41). */
export const MORE = 0x01;
export const ACK_REQ = 0x02;
export const TEXT = 0x04;
export const E2E = 0x08;
export const STATE = 0x10;
export const REQUEST = 0x20;
export const REPLY = 0x40;
