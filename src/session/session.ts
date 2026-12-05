/**
 * One browser session, with an explicit lifecycle (SPEC S8.4, S12; PLAN P3).
 *
 * `idle -> connecting -> ready -> idle` is a reconnect cycle; `shutdown()` ends
 * at `closed`. Every public browser operation goes through this object: the
 * tools, the doctor, `/web-focus` and the CLI share one instance, so there is
 * one lock holder, one owned window and one writer per tab.
 *
 * The session owns three resources and releases them in this order:
 *
 *  1. the owned tabs (closing the last one closes their window),
 *  2. the CDP client,
 *  3. the cross-process lock.
 *
 * Attach only: this file never launches, restarts or kills a browser, never
 * writes the profile and never injects a document script. The Allow prompt is a
 * human step: it is waited out (`cdp.attachWaitMs`, one notification) and then
 * reported as `E_CDP_AWAITING_ALLOW`, never routed around.
 */

import { randomUUID } from "node:crypto";

import type { Config, FocusPolicy } from "../config/index.ts";
import { WebSearchError, isWebSearchError } from "../runtime/error-codes.ts";
import { fail, toFailure } from "../runtime/errors.ts";
import { browserBrandFor, cdpAllowHint, inspectUrl } from "../runtime/host.ts";
import type { BrowserBrand } from "../runtime/host.ts";
import type { Clock, Logger } from "../runtime/types.ts";
import { captureBytes } from "../cdp/bytes.ts";
import { CdpClient as ProductionCdpClient } from "../cdp/client.ts";
import type {
  AcquirePageOptions,
  BrowserInfo,
  CdpClient,
  CdpConnectionInfo,
  CdpConnector,
  CdpEndpoint,
  CdpPage,
  FetchedBytes,
  FetchBytesOptions,
  PageKey,
} from "../cdp/types.ts";
import { SessionLock, defaultLockPath } from "./lock.ts";
import { TabPool } from "./tabs.ts";

export type SessionState = "idle" | "connecting" | "ready" | "closed";

/** What the attention layer needs to know while the Allow prompt is unanswered. */
export interface AwaitingAllowInfo {
  /** 1 for the first failed attempt. */
  attempt: number;
  elapsedMs: number;
  budgetMs: number;
  /** Brand-detected action hint (`chrome://inspect/…` vs `brave://…`). */
  hint: string;
  brand: BrowserBrand | null;
  endpoint: CdpEndpoint;
  /** True for the last event, emitted just before `E_CDP_AWAITING_ALLOW`. */
  final?: boolean;
}

export interface SessionInfo {
  state: SessionState;
  endpoint: CdpEndpoint;
  browser: BrowserInfo;
  /** `navigator.webdriver` of the browser; `null` until the first tab is opened. */
  webdriver: boolean | null;
  windowId: number | null;
  ownedTargets: Array<{ targetId: string; key: PageKey; url: string }>;
  focusedOnce: PageKey[];
  windowDegraded: boolean;
  locked: boolean;
}

export interface ConnectClientOptions {
  wsUrl: string;
  connectTimeoutMs: number;
  clock: Clock;
  log: Logger;
}

export interface SessionOptions {
  config: Config;
  discover: () => Promise<CdpEndpoint>;
  /** Test seam; production connects the raw WebSocket client. */
  connectClient?: (opts: ConnectClientOptions) => Promise<CdpClient>;
  clock: Clock;
  log: Logger;
  /** Default `$PI_CODING_AGENT_DIR/web-search.lock` or `~/.pi/agent/web-search.lock`. */
  lockPath?: string;
  heartbeatMs?: number;
  staleMs?: number;
  /** Injectable for tests; defaults to a random UUID. */
  sessionId?: string;
  /** Test seam for stale-lock reclaim; defaults to the host layer's check. */
  alive?: (pid: number) => boolean;
  /** Called while a connect waits for the user's Allow prompt. */
  onAwaitingAllow?: (info: AwaitingAllowInfo) => void;
}

/** The session surface. `CdpConnector` is the slice adapters/tools see. */
export interface Session extends CdpConnector {
  /** Idempotent while the socket is alive; a dead socket starts one fresh attach. */
  connect(): Promise<CdpConnectionInfo>;
  acquirePage(key: PageKey, options: AcquirePageOptions): Promise<CdpPage>;
  releasePage(key: PageKey): Promise<void>;
  /** Close owned tabs and the lock but keep the object reusable. */
  releaseAll(): Promise<void>;
  /** Terminal teardown; a closed session must not be reused. */
  shutdown(): Promise<void>;
  state(): SessionState;
  info(): SessionInfo | null;
  ownedTargets(): string[];
  lockPath(): string;
  focus(): Promise<void>;
  pageFor(key: PageKey): CdpPage | null;
  fetchBytes(url: string, o?: FetchBytesOptions): Promise<FetchedBytes>;
}

interface ConnectedState {
  endpoint: CdpEndpoint;
  browser: BrowserInfo;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}

function asSessionError(error: unknown): WebSearchError {
  if (isWebSearchError(error)) return error;
  return new WebSearchError(toFailure(error, { code: "E_CDP_UNAVAILABLE", stage: "connect" }));
}

export class BrowserSession implements Session {
  readonly #config: Config;
  readonly #discover: () => Promise<CdpEndpoint>;
  readonly #connectClient: NonNullable<SessionOptions["connectClient"]>;
  readonly #onAwaitingAllow: SessionOptions["onAwaitingAllow"];
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #sessionId: string;
  readonly #lock: SessionLock;

  #client: CdpClient | undefined;
  #tabs: TabPool | undefined;
  #state: SessionState = "idle";
  #cdp: ConnectedState | undefined;
  #connectPromise: Promise<CdpConnectionInfo> | undefined;
  readonly #focusedOnce = new Set<PageKey>();
  /** `navigator.webdriver` on the first tab we opened; `null` until probed. */
  #webdriver: boolean | null = null;
  /** The refusal, once seen: every later acquire fails the same way (S12.1). */
  #webdriverRefusal: WebSearchError | undefined;

  constructor(options: SessionOptions) {
    this.#config = options.config;
    this.#discover = options.discover;
    this.#connectClient =
      options.connectClient ?? ((opts) => ProductionCdpClient.connect(opts));
    this.#onAwaitingAllow = options.onAwaitingAllow;
    this.#clock = options.clock;
    this.#log = options.log;
    this.#sessionId = options.sessionId ?? randomUUID();
    this.#lock = new SessionLock({
      path: options.lockPath ?? defaultLockPath(process.env),
      sessionId: this.#sessionId,
      clock: this.#clock,
      ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
      ...(options.staleMs === undefined ? {} : { staleMs: options.staleMs }),
      ...(options.alive === undefined ? {} : { alive: options.alive }),
      warn: (event, detail) => this.#warn(event, detail),
    });
  }

  state(): SessionState {
    return this.#state;
  }

  // --- CdpConnector --------------------------------------------------------

  async connect(): Promise<CdpConnectionInfo> {
    if (this.#state === "closed") {
      throw fail("E_CDP_DISCONNECTED", "connect", {
        message: "this browser session was shut down",
        hint: "start a new pi session; a shut-down connector must not reopen the user's browser",
      });
    }
    const inFlight = this.#connectPromise;
    if (inFlight !== undefined) return await inFlight;

    const attempt = this.#connectOnce();
    this.#connectPromise = attempt;
    try {
      return await attempt;
    } finally {
      if (this.#connectPromise === attempt) this.#connectPromise = undefined;
    }
  }

  async #connectOnce(): Promise<CdpConnectionInfo> {
    let orphans: string[] = [];
    if (this.#cdp !== undefined && this.#client !== undefined) {
      if (this.#client.isConnected()) return this.#connection();
      orphans = await this.#dropDeadSession();
    }

    await this.#lock.acquire();
    this.#state = "connecting";

    try {
      const endpoint = await this.#discover();
      const client = await this.#connectWithAllowWait(endpoint);
      this.#client = client;
      this.#tabs = new TabPool({
        client,
        clock: this.#clock,
        warn: (event, detail) => this.#warn(event, detail),
      });

      const browser = await client.version();
      // Tabs we created survived the socket: close them through the new session
      // so they do not leak. No tab is opened here — the window is on demand.
      await this.#tabs.closeTargets(orphans);

      this.#cdp = { endpoint, browser };
      this.#state = "ready";
      return this.#connection();
    } catch (error) {
      await this.#cleanupFailedConnect();
      throw asSessionError(error);
    }
  }

  /**
   * The Allow prompt cannot be seen by the agent, so a handshake that hangs is
   * waited out rather than turned into a false failure. Each attempt is bounded
   * by a short socket timeout; a refusal (`ECONNREFUSED`) means nothing is
   * listening and fails immediately. Budget exhaustion is its own actionable
   * code, `E_CDP_AWAITING_ALLOW` (S8.4), not a generic transport failure.
   */
  async #connectWithAllowWait(endpoint: CdpEndpoint): Promise<CdpClient> {
    const brand = browserBrandFor(endpoint.profileDir);
    const waitMs = Math.max(0, Math.floor(this.#config.cdp.attachWaitMs));
    const attemptTimeoutMs = Math.max(500, Math.min(this.#config.cdp.connectTimeoutMs, 3000));
    const started = this.#clock.now();
    let attempt = 0;
    let last: WebSearchError | undefined;

    for (;;) {
      attempt += 1;
      try {
        return await this.#connectClient({
          wsUrl: endpoint.wsUrl,
          connectTimeoutMs: attemptTimeoutMs,
          clock: this.#clock,
          log: this.#log,
        });
      } catch (error) {
        const details = isWebSearchError(error)
          ? error.details
          : toFailure(error, { code: "E_CDP_UNAVAILABLE", stage: "connect" });
        last = fail(details.code, details.stage, {
          hint: cdpAllowHint(brand),
          ...(details.message === undefined ? {} : { message: details.message }),
        });
        if (details.code === "E_BUSY" || details.code === "E_CONFIG") throw last;

        const message = details.message ?? "";
        if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN/i.test(message)) throw last;

        const elapsedMs = this.#clock.now() - started;
        if (waitMs === 0) throw last;
        if (elapsedMs >= waitMs) {
          this.#onAwaitingAllow?.({
            attempt,
            elapsedMs,
            budgetMs: waitMs,
            hint: cdpAllowHint(brand),
            brand,
            endpoint,
            final: true,
          });
          throw fail("E_CDP_AWAITING_ALLOW", "connect", {
            message:
              `the CDP endpoint on 127.0.0.1:${endpoint.port} did not answer for ${elapsedMs}ms ` +
              `(${attempt} attempt(s)); the Allow prompt may be waiting in the browser window`,
            hint: cdpAllowHint(brand),
          });
        }

        this.#onAwaitingAllow?.({
          attempt,
          elapsedMs,
          budgetMs: waitMs,
          hint: cdpAllowHint(brand),
          brand,
          endpoint,
        });

        const remaining = waitMs - elapsedMs;
        const pause = Math.min(2_000, Math.max(250, remaining));
        try {
          await this.#clock.sleep(pause);
        } catch {
          // A clock without sleep must not turn the wait into a crash.
        }
      }
    }
  }

  async acquirePage(key: PageKey, options: AcquirePageOptions): Promise<CdpPage> {
    // A refused browser stays refused: opening more tabs on an automation-started
    // Chrome only leaves windows behind, so fail before the tab is created.
    if (this.#webdriverRefusal !== undefined) throw this.#webdriverRefusal;
    if (!this.isConnected()) await this.connect();
    const tabs = this.#tabs;
    if (tabs === undefined) {
      throw fail("E_CDP_DISCONNECTED", "connect", {
        message: "acquirePage() has no CDP session",
        hint: "the session was released; call connect() again (or run /web-doctor)",
      });
    }

    // The window opens here, on demand, with the page this tool actually wants:
    // a tab is never parked on a blank page waiting for a navigation.
    const page = await tabs.acquire(key, options.url);
    await this.#probeWebdriver(page);
    if (this.#wantsFocus(key)) {
      await page.bringToFront();
      this.#focusedOnce.add(key);
    }
    return page;
  }

  /**
   * Attach only: a browser an automation tool started carries
   * `navigator.webdriver`. The first tab we open is the first moment we can ask,
   * and the answer is remembered for the rest of the session (S12.1).
   */
  async #probeWebdriver(page: CdpPage): Promise<void> {
    if (this.#webdriverRefusal !== undefined) throw this.#webdriverRefusal;
    if (this.#webdriver !== null) return;
    let webdriver: unknown;
    try {
      webdriver = await page.evaluate<unknown>("navigator.webdriver");
    } catch (error) {
      this.#warn("webdriver_probe_failed", `could not read navigator.webdriver: ${describeError(error)}`);
      return;
    }
    if (webdriver !== true) {
      this.#webdriver = false;
      return;
    }
    const brand = browserBrandFor(this.#cdp?.endpoint.profileDir);
    this.#webdriverRefusal = fail("E_CDP_UNAVAILABLE", "connect", {
      message: "navigator.webdriver is true on the CDP-attached tab",
      hint:
        "this browser was started by an automation tool; close it and attach to your normal " +
        `profile via ${inspectUrl(brand)} → Allow — the extension never starts a browser itself`,
    });
    throw this.#webdriverRefusal;
  }

  async releasePage(key: PageKey): Promise<void> {
    this.#focusedOnce.delete(key);
    await this.#tabs?.release(key);
  }

  async releaseAll(): Promise<void> {
    const tabs = this.#tabs;
    const client = this.#client;
    this.#tabs = undefined;
    this.#client = undefined;
    this.#cdp = undefined;
    this.#focusedOnce.clear();
    this.#webdriver = null;
    this.#webdriverRefusal = undefined;
    this.#state = "idle";

    try {
      await tabs?.releaseAll();
    } finally {
      if (client !== undefined) {
        try {
          await client.close();
        } catch (error) {
          this.#warn("session_close_failed", describeError(error));
        }
      }
      await this.#lock.release();
    }
  }

  async shutdown(): Promise<void> {
    await this.releaseAll();
    this.#state = "closed";
  }

  isConnected(): boolean {
    return this.#state === "ready" && this.#client?.isConnected() === true;
  }

  endpoint(): CdpEndpoint | null {
    return this.#cdp?.endpoint ?? null;
  }

  // --- doctor / command surface -------------------------------------------

  info(): SessionInfo | null {
    const state = this.#cdp;
    if (state === undefined) return null;
    const tabs = this.#tabs;
    return {
      state: this.#state,
      endpoint: state.endpoint,
      browser: state.browser,
      webdriver: this.#webdriver,
      windowId: tabs?.windowId() ?? null,
      ownedTargets: tabs?.ownedInfo() ?? [],
      focusedOnce: [...this.#focusedOnce],
      windowDegraded: tabs?.windowDegraded() ?? false,
      locked: this.#lock.held,
    };
  }

  ownedTargets(): string[] {
    return this.#tabs?.ownedIds() ?? [];
  }

  lockPath(): string {
    return this.#lock.path;
  }

  pageFor(key: PageKey): CdpPage | null {
    return this.#tabs?.pageFor(key) ?? null;
  }

  // --- response bytes through the browser ---------------------------------

  async fetchBytes(url: string, o: FetchBytesOptions = {}): Promise<FetchedBytes> {
    const client = this.#client;
    if (client === undefined || !this.isConnected()) {
      throw fail("E_CDP_UNAVAILABLE", "read", {
        message: "fetchBytes was called before the browser session was connected",
        hint: "call connect() (or run /web-doctor) before reading bytes",
      });
    }
    return await captureBytes(client, url, o);
  }

  // --- focus ---------------------------------------------------------------

  /**
   * Raise the newest tab this extension opened (`/web-focus`). A tab the user
   * closed is skipped; a foreign tab is never raised (S12.3).
   */
  async focus(): Promise<void> {
    const client = this.#client;
    if (this.#cdp === undefined || client === undefined) {
      throw fail("E_CDP_DISCONNECTED", "connect", {
        message: "focus() was called before connect()",
        hint: "run /web-doctor first; focusing only applies to a window this extension already owns",
      });
    }

    let live: Set<string>;
    try {
      live = new Set((await client.targets()).map((target) => target.id));
    } catch (error) {
      throw asSessionError(error);
    }

    const tabs = this.#tabs;
    const newest = tabs?.newest((targetId) => live.has(targetId));
    if (newest === undefined) return;
    try {
      await newest.page.bringToFront();
    } catch (error) {
      this.#warn("focus_failed", `could not raise an owned target: ${describeError(error)}`);
    }
  }

  // --- state ---------------------------------------------------------------

  #wantsFocus(key: PageKey): boolean {
    const policy: FocusPolicy = this.#config.window.focus;
    if (policy === "always") return true;
    if (policy === "session") return !this.#focusedOnce.has(key);
    return false;
  }

  #connection(): CdpConnectionInfo {
    const state = this.#cdp;
    if (state === undefined) {
      throw fail("E_CDP_DISCONNECTED", "connect", {
        message: "the session is not connected",
        hint: "call connect() (or run /web-doctor) before using the browser",
      });
    }
    return { endpoint: state.endpoint, browser: state.browser, webdriver: this.#webdriver };
  }

  async #dropDeadSession(): Promise<string[]> {
    const tabs = this.#tabs;
    const client = this.#client;
    const orphans = tabs?.detach() ?? [];

    this.#tabs = undefined;
    this.#client = undefined;
    this.#cdp = undefined;
    this.#state = "idle";
    this.#focusedOnce.clear();
    this.#webdriver = null;
    this.#webdriverRefusal = undefined;

    if (client !== undefined) {
      try {
        await client.close();
      } catch (error) {
        this.#warn("session_close_failed", describeError(error));
      }
    }

    this.#warn(
      "cdp_stale_session",
      `the CDP socket is dead; dropping ${orphans.length} owned target(s) and reconnecting`,
    );
    return orphans;
  }

  async #cleanupFailedConnect(): Promise<void> {
    const tabs = this.#tabs;
    const client = this.#client;
    this.#tabs = undefined;
    this.#client = undefined;
    this.#cdp = undefined;
    this.#focusedOnce.clear();
    this.#webdriver = null;
    this.#webdriverRefusal = undefined;

    try {
      await tabs?.releaseAll();
    } finally {
      if (client !== undefined) {
        try {
          await client.close();
        } catch (error) {
          this.#warn("session_close_failed", describeError(error));
        }
      }
      // A failed connect must not leave a lock that blocks every later attempt.
      await this.#lock.release();
      this.#state = "idle";
    }
  }

  #warn(event: string, detail: string): void {
    void this.#log
      .write({ ts: new Date(this.#clock.now()).toISOString(), level: "warn", event, message: detail })
      .catch(() => undefined);
  }
}

export function createSession(options: SessionOptions): Session {
  return new BrowserSession(options);
}
