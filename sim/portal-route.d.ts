// Types of portal-route.js (plain JS, served as it is to the simulator's portal page).
import type { RouteMessage } from "./portal-core.js";

export declare const TRAIL_MAX: number;
export declare const PUSH_MAX: number;
export declare const PUSH_WINDOW_MS: number;
export declare const AFTER_BACK_MS: number;

export declare function isRoute(r: unknown): r is string;
export declare function titleOf(t: unknown): string | null;
export declare function iconOf(i: unknown): string | null;
/** What is wrong with a devui:route of the frame, or null. */
export declare function badRoute(m: Record<string, unknown>): string | null;

export interface RouteHostOptions {
  window?: unknown;
  /** The route also goes in the address, as `#r=`; without it, only in history.state. */
  url?: boolean;
  /** The user's transient activation (default `navigator.userActivation.isActive`); undefined = not known. */
  active?: () => boolean | undefined;
  now?: () => number;
  log?: (text: string) => void;
}

export interface RouteHost {
  current(): { route: string; title: string | null; icon: string | null };
  /** `route=…` for the frame's fragment, or nothing at the page's first screen. */
  fragment(): string;
  open(post: (m: unknown) => void): void;
  receive(m: RouteMessage): void;
  close(): void;
}

export declare function createRouteHost(o?: RouteHostOptions): RouteHost;
