// Types of portal-phone.js (plain JS, served as it is to the simulator's portal page).

export type PhoneFeature = "notice" | "alarm" | "alert" | "location" | "sos" | "ble";
export type PhoneFeatures = Partial<Record<PhoneFeature, "granted" | "ask" | "denied" | "suspended">>;

export declare const FEATURES: readonly PhoneFeature[];
export declare const STATES: readonly string[];
export declare const LIMIT: number;
export declare const BLE_LIMIT: number;

export interface PhoneHostOptions {
  log: (text: string, refused: boolean) => void;
  /** The app's own screen: `answer(true)` when the person permits it. */
  ask: (feature: PhoneFeature, answer: (yes: boolean) => void) => void;
  /** The person's answer changed the states. */
  changed?: (features: PhoneFeatures) => void;
  /** The page's list of alarms, in the place of the one before. */
  alarms?: (list: Record<string, unknown>[]) => void;
  /** The user's transient activation (default `navigator.userActivation.isActive`); undefined = not known. */
  active?: () => boolean | undefined;
  now?: () => number;
}

export interface PhoneHost {
  set(features: PhoneFeatures): void;
  open(post: (m: unknown) => void): void;
  visible(on: boolean): void;
  /** The Bluetooth device gets out of reach; false when it was not connected. */
  drop(): boolean;
  /** The Bluetooth device refuses what it is asked (`FAILED`), or takes it again. */
  refuse(on: boolean): void;
  receive(m: Record<string, unknown>): void;
}

export declare function createPhoneHost(o: PhoneHostOptions): PhoneHost;
