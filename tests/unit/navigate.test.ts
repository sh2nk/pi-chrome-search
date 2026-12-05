/**
 * `CdpPage.navigate` against a tab that `Target.createTarget` opened with its
 * first page (S12.1).
 *
 * The session opens the work tab with the URL the tool is about to request, and
 * `navigate()` must not ask the site for it a second time. The trap is that a
 * tab can still show its initial empty document: that document reports
 * `readyState: "complete"`, and the commit of the opening navigation is not
 * replayed to a session that attached after it started. Trusting `readyState`
 * there resolves the navigation on `about:blank`, which is what `web_read` then
 * reports as a blocked landing.
 *
 * The fake below models exactly that: a document that is `complete` but still
 * `about:blank`, a commit that only becomes visible as `location.href` changes,
 * and a `Page.frameNavigated` emitted only for navigations we drive ourselves.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createCdpPage } from "../../src/cdp/page.ts";
import type {
  BrowserInfo,
  CdpClient,
  CdpEventHandler,
  CdpTarget,
} from "../../src/cdp/types.ts";
import { WebSearchError } from "../../src/runtime/error-codes.ts";

const BROWSER: BrowserInfo = {
  product: "Chrome/157.0.0.0",
  protocolVersion: "1.3",
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
  revision: "@fake",
  jsVersion: "15.7",
};

interface Command {
  method: string;
  params: Record<string, unknown>;
}

const TARGET = "target-1";

class NavigateHarness implements CdpClient {
  readonly commands: Command[] = [];
  /** Expressions evaluated while the document was still `about:blank`. */
  readonly prematureReadiness: string[] = [];
  /** What `location.href` answers now. */
  documentUrl: string;
  readyState: "loading" | "complete" = "complete";
  /** Commit the opening request to `documentUrl` after this many href reads. */
  commitAfterReads = 0;

  #reads = 0;
  #loader = 1;
  #handlers = new Map<string, Set<CdpEventHandler>>();
  #sessionId = "session-1";

  constructor(documentUrl: string) {
    this.documentUrl = documentUrl;
  }

  // --- CdpClient ---------------------------------------------------------

  isConnected(): boolean {
    return true;
  }

  async version(): Promise<BrowserInfo> {
    return BROWSER;
  }

  async targets(): Promise<CdpTarget[]> {
    return [{ id: TARGET, type: "page", title: "", url: this.documentUrl }];
  }

  async attach(): Promise<{ targetId: string; sessionId: string }> {
    return { targetId: TARGET, sessionId: this.#sessionId };
  }

  async detach(): Promise<void> {}

  async createTarget(): Promise<string> {
    return TARGET;
  }

  async closeTarget(): Promise<void> {}

  sessionIdFor(): string | undefined {
    return this.#sessionId;
  }

  targetUrlFor(): string | undefined {
    return this.documentUrl;
  }

  on(method: string, handler: CdpEventHandler): () => void {
    let handlers = this.#handlers.get(method);
    if (handlers === undefined) {
      handlers = new Set();
      this.#handlers.set(method, handlers);
    }
    handlers.add(handler);
    return () => handlers?.delete(handler);
  }

  async close(): Promise<void> {
    this.#handlers.clear();
  }

  async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.commands.push({ method, params });
    switch (method) {
      case "Page.enable":
        return {} as T;
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "main", loaderId: `loader-${this.#loader}`, url: this.documentUrl } } } as T;
      case "Page.navigate": {
        // A navigation we drive: Chrome commits it and reports the new loader.
        this.#loader += 1;
        this.documentUrl = String(params.url ?? "");
        this.readyState = "complete";
        this.#emit("Page.frameNavigated", {
          frame: { id: "main", loaderId: `loader-${this.#loader}`, url: this.documentUrl },
        });
        return { frameId: "main" } as T;
      }
      case "Runtime.evaluate": {
        const expression = String(params.expression ?? "");
        if (expression === "document.readyState") {
          if (this.documentUrl.startsWith("about:")) this.prematureReadiness.push(expression);
          return { result: { value: this.readyState } } as T;
        }
        if (expression === "location.href") {
          this.#readHref();
          return { result: { value: this.documentUrl } } as T;
        }
        return { result: { value: null } } as T;
      }
      default:
        return {} as T;
    }
  }

  // --- test controls -----------------------------------------------------

  /** The opening request of a tab that `createTarget` started lands now. */
  commitOpening(url: string): void {
    this.documentUrl = url;
  }

  navigateCount(): number {
    return this.commands.filter((command) => command.method === "Page.navigate").length;
  }

  #readHref(): void {
    if (this.commitAfterReads === 0) return;
    this.#reads += 1;
    if (this.#reads < this.commitAfterReads) return;
    this.commitAfterReads = 0;
    this.documentUrl = this.#pendingOpening ?? this.documentUrl;
  }

  #pendingOpening: string | undefined;

  /** The URL the opening navigation will land on, once `commitAfterReads` reads pass. */
  setOpeningLanding(url: string): void {
    this.#pendingOpening = url;
    this.documentUrl = "about:blank";
  }

  #emit(method: string, params: Record<string, unknown>): void {
    for (const handler of [...(this.#handlers.get(method) ?? [])]) handler(params, this.#sessionId);
  }
}

const SERP = "https://www.google.com/search?q=rust+async";

test("S12.1 an opening request is not asked twice, and its empty document is not reported as loaded", async () => {
  const client = new NavigateHarness("about:blank");
  client.setOpeningLanding(SERP);
  client.commitAfterReads = 3; // the opening request commits after two failed probes
  const page = createCdpPage(client, TARGET, { initialUrl: SERP });

  await page.navigate(SERP);

  assert.deepEqual(client.prematureReadiness, [], "readiness is never judged on about:blank");
  assert.equal(client.navigateCount(), 0, "the opening request is the page's own");
  assert.equal(page.url(), SERP, "the cached URL is the document that committed");
  assert.equal(await page.currentUrl(), SERP);
});

test("S12.1 a redirect of the opening request is the landing, not a reason to ask again", async () => {
  const client = new NavigateHarness("about:blank");
  client.setOpeningLanding("https://www.google.com/?hl=en");
  client.commitAfterReads = 2;
  const page = createCdpPage(client, TARGET, { initialUrl: SERP });

  await page.navigate(SERP);

  assert.equal(client.navigateCount(), 0, "no second request for the same start");
  assert.equal(await page.currentUrl(), "https://www.google.com/?hl=en", "the redirect target is reported");
});

test("S12.1 a document that never leaves about:blank times out instead of faking a load", async () => {
  const client = new NavigateHarness("about:blank");
  const page = createCdpPage(client, TARGET, { initialUrl: SERP });

  await assert.rejects(
    () => page.navigate(SERP, { timeoutMs: 300 }),
    (error: unknown) => error instanceof WebSearchError && error.details.code === "E_TIMEOUT",
    "a blank tab must not pass as the requested page",
  );
  assert.equal(client.navigateCount(), 0);
  assert.deepEqual(client.prematureReadiness, [], "and readiness was never consulted");
});

test("S12.1 a tab opened with A and navigated to B still navigates back to A", async () => {
  const other = "https://example.org/article";
  const client = new NavigateHarness("about:blank");
  const page = createCdpPage(client, TARGET, { initialUrl: SERP });

  client.commitOpening(SERP); // the opening request landed before the first navigate
  await page.navigate(other);
  await page.navigate(SERP);

  const urls = client.commands
    .filter((command) => command.method === "Page.navigate")
    .map((command) => String(command.params.url ?? ""));
  assert.deepEqual(urls, [other, SERP], "the stale opening URL never suppresses a real navigation");
  assert.equal(await page.currentUrl(), SERP);
});
