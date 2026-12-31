// Types of portal-core.js (plain JS, served as it is to the simulator's portal page).

import type { PhoneHost } from "./portal-phone.js";

export declare const STORAGE_MAX: number;
export declare const MAX_LINK: number;
export declare const LINK_PAUSE_MS: number;

/** A `devui:route` of the frame, checked by badRoute(). */
export interface RouteMessage {
  type: "devui:route";
  v: 1;
  n: number;
  route: string;
  mode: "push" | "replace" | "back";
  title: string | null;
  icon: string | null;
}

export interface PortalStore {
  get(k: string): string | undefined;
  set(k: string, v: string): void;
  delete(k: string): void;
  keys(): string[];
}

export interface PortalOptions {
  labelOrigin: string;
  token: () => Promise<{ token: string | null; locale?: string; theme?: string; time_zone?: string }>;
  store: PortalStore;
  log: (text: string, refused: boolean) => void;
  closed?: (code: number) => void;
  /** Who keeps the page's route (portal-route.js); without it, a host of before `devui:route`. */
  routes?: { open(post: (m: unknown) => void): void; receive(m: RouteMessage): void };
  /** The pretend phone (portal-phone.js); without it, a host with no `devui:phone`. */
  phone?: PhoneHost;
  /** Answers the `{op: "history"}` of a contract (P95), as the cloud; without it, the 503 of the simple database. */
  db?: (query: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
  /** A devui:link the user must confirm (Q8): `answer(open)` once they choose; one at a time. */
  link?: (url: string, answer: (open: boolean) => void) => void;
  /** The user's transient activation (default `navigator.userActivation.isActive`); undefined = not known. */
  active?: () => boolean | undefined;
  now?: () => number;
  MessageChannel?: typeof MessageChannel;
}

export interface FrameWindow {
  postMessage(data: unknown, target: string, transfer?: unknown[]): void;
}

export interface Portal {
  reset(): void;
  /** `devui:user` to the frame through its port (T22.4); false when the frame has no port yet. */
  user(p: { locale?: string; theme?: string; time_zone?: string }): boolean;
  /** `devui:visible` to the frame (§13r), now and at each hello from then on. */
  visible(on: boolean): void;
  onMessage(ev: { source: unknown; origin: string; data: unknown }, frame: FrameWindow | null): void;
}

export declare function createPortal(o: PortalOptions): Portal;
