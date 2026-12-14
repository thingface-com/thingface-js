// Types of portal-core.js (plain JS, served as it is to the simulator's portal page).

export declare const STORAGE_MAX: number;
export declare const MAX_LINK: number;
export declare const LINK_PAUSE_MS: number;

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
  onMessage(ev: { source: unknown; origin: string; data: unknown }, frame: FrameWindow | null): void;
}

export declare function createPortal(o: PortalOptions): Portal;
