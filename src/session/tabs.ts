/**
 * The owned window (SPEC S12.1, S12.3).
 *
 * There is no persistent tab and no home screen: the window is opened the first
 * time a tool needs a tab, and every tab this extension creates is placed in it,
 * so the agent's work stays in one window the user can close or keep. A tab the
 * user closed — or the whole window — is forgotten and recreated on the next
 * acquire, never reported as an error.
 *
 * The only tab ids this module ever closes are ids it created (`#owned`). A
 * target that appeared in the user's window by other means is invisible here,
 * which is what makes "never close a foreign tab" structural.
 */

import type { Clock } from "../runtime/types.ts";
import { createCdpPage } from "../cdp/page.ts";
import type { CdpClient, CdpPage, PageKey } from "../cdp/types.ts";

export interface OwnedTab {
  targetId: string;
  key: PageKey;
  page: CdpPage;
}

export interface OwnedTabInfo {
  targetId: string;
  key: PageKey;
  url: string;
}

export interface TabPoolOptions {
  client: CdpClient;
  clock: Clock;
  warn: (event: string, detail: string) => void;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class TabPool {
  readonly #client: CdpClient;
  readonly #clock: Clock;
  readonly #warn: (event: string, detail: string) => void;

  readonly #pages = new Map<PageKey, OwnedTab>();
  /** Target ids this pool created. The only ids `release*` may close. */
  readonly #owned = new Set<string>();

  /** The window we opened, or `null` while no window is needed yet. */
  #windowId: number | null = null;
  /** True when a tab could not be placed and a dedicated window had to be forced. */
  #windowDegraded = false;

  constructor(options: TabPoolOptions) {
    this.#client = options.client;
    this.#clock = options.clock;
    this.#warn = options.warn;
  }

  pageFor(key: PageKey): CdpPage | undefined {
    return this.#pages.get(key)?.page;
  }

  /**
   * The most recently created tab this pool still counts as live, so
   * `/web-focus` raises a tab that exists instead of the last one it made.
   *
   * `Map` keeps insertion order and a reused tab is not reinserted, so walking
   * backwards visits the newest first. A tab the user closed stays in the map
   * until the next acquire; `isLive` filters those out.
   */
  newest(isLive: (targetId: string) => boolean): OwnedTab | undefined {
    const tabs = [...this.#pages.values()];
    for (let index = tabs.length - 1; index >= 0; index -= 1) {
      const tab = tabs[index];
      if (tab !== undefined && isLive(tab.targetId)) return tab;
    }
    return undefined;
  }

  windowId(): number | null {
    return this.#windowId;
  }

  windowDegraded(): boolean {
    return this.#windowDegraded;
  }

  ownedIds(): string[] {
    return [...this.#owned];
  }

  ownedInfo(): OwnedTabInfo[] {
    const list: OwnedTabInfo[] = [];
    for (const tab of this.#pages.values()) {
      if (!this.#owned.has(tab.targetId)) continue;
      list.push({ targetId: tab.targetId, key: tab.key, url: tab.page.url() });
    }
    return list;
  }

  /**
   * Idempotent acquisition. A live tab is reused; a tab the user closed is
   * forgotten and replaced with one that opens `url` — never a blank tab.
   */
  async acquire(key: PageKey, url: string): Promise<CdpPage> {
    const existing = this.#pages.get(key);
    if (existing !== undefined) {
      if (await this.#targetExists(existing.targetId)) {
        if (this.#client.sessionIdFor(existing.targetId) === undefined) {
          await this.#client.attach(existing.targetId);
        }
        return existing.page;
      }
      this.#pages.delete(key);
      this.#owned.delete(existing.targetId);
      this.#warn("tab_lost", `owned ${key} tab ${existing.targetId} is gone; opening a new one`);
    }

    const created = await this.#createTarget(url);
    this.#pages.set(key, { targetId: created.targetId, key, page: created.page });
    return created.page;
  }

  /**
   * Drop one cached tab and close it when we created it. A PDF read uses this
   * because Chrome swaps a PDF tab's document into an out-of-process viewer,
   * leaving the flattened session detached and the next read broken.
   */
  async release(key: PageKey): Promise<void> {
    const owned = this.#pages.get(key);
    if (owned === undefined) return;
    this.#pages.delete(key);
    this.#owned.delete(owned.targetId);
    await this.#closeTargetQuietly(owned.targetId);
  }

  /** Close every tab this pool created. Foreign targets are never in `#owned`. */
  async releaseAll(): Promise<void> {
    for (const targetId of [...this.#owned]) await this.#closeTargetQuietly(targetId);
    this.#owned.clear();
    this.#pages.clear();
    this.#windowId = null;
    this.#windowDegraded = false;
  }

  /**
   * Forget the owned tabs without closing them and return their ids. Used when
   * the socket died past its one reconnect: the tabs still exist in Chrome and
   * must be closed through the *next* client, but the old one cannot do it.
   */
  detach(): string[] {
    const ids = [...this.#owned];
    this.#owned.clear();
    this.#pages.clear();
    this.#windowId = null;
    this.#windowDegraded = false;
    return ids;
  }

  async closeTargets(ids: readonly string[]): Promise<void> {
    for (const targetId of ids) await this.#closeTargetQuietly(targetId);
  }

  /**
   * Place a new tab in the owned window when that window still exists, and open
   * a dedicated one otherwise: the first tab of a session opens the window, a
   * later tab joins it, and a window the user closed is replaced on demand.
   */
  async #createTarget(url: string): Promise<{ targetId: string; page: CdpPage }> {
    if (await this.#windowHosted()) {
      let targetId: string;
      try {
        targetId = await this.#client.createTarget(url, { newWindow: false });
      } catch (error) {
        this.#warn(
          "tab_placement_failed",
          `could not create a tab in the owned window: ${describeError(error)}`,
        );
        return await this.#openDedicated(url, true);
      }

      const placedIn = await this.#windowForTarget(targetId);
      if (placedIn === this.#windowId) return this.#own(targetId, url);

      // Chrome puts a plain new tab in the *focused* window, which need not be
      // ours. We created this target, so closing it is allowed; the user's
      // window and its tabs are untouched.
      this.#warn(
        "tab_foreign_window",
        `a new tab landed in window ${String(placedIn)}, not the owned window ${String(this.#windowId)}; opening a dedicated window`,
      );
      await this.#closeTargetQuietly(targetId);
      return await this.#openDedicated(url, true);
    }

    return await this.#openDedicated(url, false);
  }

  async #openDedicated(url: string, forced: boolean): Promise<{ targetId: string; page: CdpPage }> {
    const targetId = await this.#client.createTarget(url, { newWindow: true });
    const windowId = await this.#windowForTarget(targetId);
    if (windowId !== null) this.#windowId = windowId;
    if (forced) this.#windowDegraded = true;
    return this.#own(targetId, url);
  }

  async #own(targetId: string, url: string): Promise<{ targetId: string; page: CdpPage }> {
    this.#owned.add(targetId);
    await this.#client.attach(targetId);
    const page = createCdpPage(this.#client, targetId, { clock: this.#clock, initialUrl: url });
    return { targetId, page };
  }

  /** Is the owned window still there, i.e. does one of our tabs live in it? */
  async #windowHosted(): Promise<boolean> {
    const windowId = this.#windowId;
    if (windowId === null) return false;
    for (const tab of this.#pages.values()) {
      if (!this.#owned.has(tab.targetId)) continue;
      if (!(await this.#targetExists(tab.targetId))) continue;
      if ((await this.#windowForTarget(tab.targetId)) === windowId) return true;
    }
    return false;
  }

  async #targetExists(targetId: string): Promise<boolean> {
    const targets = await this.#client.targets();
    return targets.some((target) => target.id === targetId);
  }

  async #windowForTarget(targetId: string): Promise<number | null> {
    try {
      const result = await this.#client.send<Record<string, unknown>>("Browser.getWindowForTarget", { targetId });
      const windowId = isRecord(result) ? result.windowId : undefined;
      return typeof windowId === "number" && Number.isFinite(windowId) ? windowId : null;
    } catch (error) {
      // An unknown window id disables placement checks; it must not fail a search.
      this.#warn("window_lookup_failed", describeError(error));
      return null;
    }
  }

  async #closeTargetQuietly(targetId: string): Promise<void> {
    try {
      await this.#client.closeTarget(targetId);
    } catch (error) {
      this.#warn("target_close_failed", `could not close owned target ${targetId}: ${describeError(error)}`);
    }
  }
}
