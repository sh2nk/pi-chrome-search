/**
 * The owned window (S12.1, S12.2): the window opens on demand, every tab we open
 * lands in it, and the newest tab stays in front until another one is created.
 *
 * There is no anchor, no panel and no hand-back any more, so what these tests
 * assert is what the owner sees: one window, opened by the first tool call that
 * needs a tab, with the page it asked for; a second tab joins that window; a tab
 * or a window the user closed is recreated without an error and without touching
 * a foreign tab; and `window.focus` decides only whether we raise the tab we open.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { isWebSearchError } from "../../src/runtime/error-codes.ts";
import { createSessionHarness, type SessionHarness } from "../helpers/session-harness.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function harness(
  options: Parameters<typeof createSessionHarness>[0] = {},
): Promise<SessionHarness> {
  const created = await createSessionHarness(options);
  cleanups.push(async () => await created.cleanup());
  return created;
}

const OPEN = { url: "https://www.google.com/search?q=rust+async" };

/** The failure details of a call that must not succeed. */
async function failureOf(run: () => Promise<unknown>): Promise<{ code: string; stage: string }> {
  try {
    await run();
  } catch (error) {
    assert.ok(isWebSearchError(error), `expected a WebSearchError, got ${String(error)}`);
    return { code: error.details.code, stage: error.details.stage };
  }
  throw new Error("expected the call to fail");
}

/** Every tab the pool created, in order. */
function created(client: SessionHarness["client"]): Array<{ url: string; newWindow: boolean }> {
  return client.created.map(({ url, newWindow }) => ({ url, newWindow }));
}

test("S12.1 nothing is opened before a tool asks for a tab", async () => {
  const rig = await harness();
  await rig.session.connect();

  assert.deepEqual(created(rig.client), [], "connect() opens no tab and no window");
  assert.equal(rig.session.info()?.windowId, null, "and no window is claimed yet");
  assert.equal(rig.session.info()?.webdriver, null, "the webdriver probe waits for a real tab");
});

test("S12.1 the first tab opens the window with the page it was asked for", async () => {
  const rig = await harness({
    configure: (config) => {
      config.window.focus = "session";
    },
  });
  await rig.session.connect();
  await rig.session.acquirePage("google", OPEN);

  assert.deepEqual(created(rig.client), [{ url: OPEN.url, newWindow: true }], "one window, one request");
  assert.equal(
    rig.session.info()?.windowId,
    rig.client.created[0]?.windowId,
    "the session claims the window its first tab opened",
  );
  assert.equal(rig.session.info()?.webdriver, false, "the first tab answers the webdriver probe");
  assert.deepEqual(rig.raises(), [rig.targetFor("google")], "the tab we open is raised once");
  assert.equal(
    rig.client.commands.filter((command) => command.method === "Page.navigate").length,
    0,
    "the opening request is the page's own; the engine is not asked twice",
  );
});

test("S12.1 a later tab lands in the owned window instead of a second one", async () => {
  const rig = await harness();
  await rig.session.connect();
  await rig.session.acquirePage("google", OPEN);
  await rig.session.acquirePage("duckduckgo", { url: "https://duckduckgo.com/?q=rust" });

  const calls = created(rig.client);
  assert.deepEqual(calls, [
    { url: OPEN.url, newWindow: true },
    { url: "https://duckduckgo.com/?q=rust", newWindow: false },
  ], "the second tab is a tab in the window we already own");
  assert.equal(
    rig.session.info()?.windowId,
    rig.client.created[0]?.windowId,
    "one window serves both engines",
  );
  assert.equal(rig.session.info()?.ownedTargets.length, 2);
});

test("S12.1 a tab that landed in a foreign window is replaced by a dedicated one", async () => {
  const rig = await harness();
  await rig.session.connect();
  await rig.session.acquirePage("google", OPEN);
  // The user clicked their own window: a plain tab would land in it.
  rig.client.focusWindow(7);
  await rig.session.acquirePage("duckduckgo", { url: "https://duckduckgo.com/?q=rust" });

  const calls = created(rig.client);
  assert.equal(calls.length, 3, "the misplaced tab is closed and a dedicated window is opened");
  assert.deepEqual(
    calls.map((call) => call.newWindow),
    [true, false, true],
    "window, misplaced tab, dedicated window",
  );
  const misplaced = rig.client.created[1]?.id;
  assert.ok(misplaced !== undefined);
  assert.deepEqual(rig.client.closed, [misplaced], "only the tab we created is closed");
  assert.equal(rig.client.closed.includes("user-tab"), false);
  assert.equal(rig.session.info()?.windowDegraded, true, "the report says placement degraded");
});

test("S12.1 a window the user closed is replaced on demand, without an error", async () => {
  const rig = await harness();
  await rig.session.connect();
  const first = await rig.session.acquirePage("google", OPEN);
  assert.equal(first.url(), OPEN.url);

  // The owner closes the window: every owned tab disappears with it.
  rig.client.userCloseTarget(rig.targetFor("google"));

  const next = await rig.session.acquirePage("google", OPEN);
  assert.notEqual(next, first, "a fresh tab is opened");
  const calls = created(rig.client);
  assert.deepEqual(calls, [
    { url: OPEN.url, newWindow: true },
    { url: OPEN.url, newWindow: true },
  ], "the replacement is a new window, not a tab in someone else's");
  assert.equal(rig.session.state(), "ready");
  assert.ok(
    rig.logs.some((row) => row.event === "tab_lost"),
    "the lost window is reported, not swallowed",
  );
});

test("S12.2 a foreign tab is never closed and never raised", async () => {
  const rig = await harness({
    configure: (config) => {
      config.window.focus = "always";
    },
  });
  rig.client.addForeignTarget("user-tab", "https://example.org/");
  await rig.session.connect();
  await rig.session.acquirePage("google", OPEN);
  const first = rig.session.info()?.ownedTargets[0]?.targetId;
  await rig.session.releasePage("google");
  await rig.session.acquirePage("google", OPEN);

  assert.deepEqual(rig.client.closed, [first], "only our own tab was closed");
  assert.equal(rig.client.closed.includes("user-tab"), false);
  assert.ok(
    rig.raises().every((target) => target !== "user-tab"),
    "a raise never touches the user's tab",
  );
});

test("S12.2 focus:never leaves the screen alone", async () => {
  const rig = await harness({
    configure: (config) => {
      config.window.focus = "never";
    },
  });
  await rig.session.connect();
  await rig.session.acquirePage("google", OPEN);
  await rig.session.acquirePage("yandex", { url: "https://yandex.ru/search/?text=rust" });

  assert.deepEqual(rig.raises(), [], "no automatic raise");
  await rig.session.focus();
  assert.deepEqual(rig.raises(), [rig.targetFor("yandex")], "/web-focus raises the newest tab");
});

test("S12.2 focus:session raises each tab once, focus:always every time", async () => {
  const session = await harness({
    configure: (config) => {
      config.window.focus = "session";
    },
  });
  await session.session.connect();
  await session.session.acquirePage("google", OPEN);
  const google = session.targetFor("google");
  assert.deepEqual(session.raises(), [google]);
  await session.session.acquirePage("google", OPEN);
  assert.deepEqual(session.raises(), [google], "the same tab is not raised twice");

  const always = await harness({
    configure: (config) => {
      config.window.focus = "always";
    },
  });
  await always.session.connect();
  await always.session.acquirePage("google", OPEN);
  await always.session.acquirePage("google", OPEN);
  assert.deepEqual(always.raises(), [always.targetFor("google"), always.targetFor("google")]);
});

test("S12.5 the read slot opens its page and releases its tab", async () => {
  const rig = await harness();
  await rig.session.connect();
  await rig.session.acquirePage("read#1", { url: "https://example.org/article" });

  assert.deepEqual(created(rig.client), [{ url: "https://example.org/article", newWindow: true }]);
  const slot = rig.session.info()?.ownedTargets[0]?.targetId;
  await rig.session.releasePage("read#1");
  assert.deepEqual(rig.client.closed, [slot], "the slot's tab is closed, not parked");
  assert.equal(rig.session.info()?.ownedTargets.length, 0);
});

test("S12.1 no tab is ever parked on about:blank", async () => {
  const rig = await harness();
  await rig.session.connect();
  await rig.session.acquirePage("google", OPEN);
  await rig.session.acquirePage("duckduckgo", { url: "https://duckduckgo.com/?q=rust" });
  await rig.session.acquirePage("read#1", { url: "https://example.org/a" });

  const blank = created(rig.client).filter((call) => call.url === "about:blank");
  assert.deepEqual(blank, [], "every tab is created with a real page");
  assert.equal(
    rig.evaluations().some((expression) => expression.includes("__wcsPanel")),
    false,
    "and nothing paints a home screen",
  );
});
test("S12.2 /web-focus raises the newest tab that is still alive", async () => {
  const rig = await harness();
  await rig.session.connect();
  await rig.session.acquirePage("google", OPEN);
  await rig.session.acquirePage("yandex", { url: "https://yandex.ru/search/?text=rust" });
  const google = rig.targetFor("google");

  // The user closed the newest tab; the next one in line is still ours and live.
  rig.client.userCloseTarget(rig.targetFor("yandex"));
  await rig.session.focus();

  assert.deepEqual(rig.raises(), [google], "the newest live owned tab is raised, not nothing");
});

test("S12.1 an automation-started browser is refused once, not once per tab", async () => {
  let probes = 0;
  const rig = await harness({
    evaluate: (expression) => {
      if (expression.includes("navigator.webdriver")) {
        probes += 1;
        return true;
      }
      return false;
    },
  });
  await rig.session.connect();

  const first = await failureOf(() => rig.session.acquirePage("google", OPEN));
  const second = await failureOf(() =>
    rig.session.acquirePage("duckduckgo", { url: "https://duckduckgo.com/?q=rust" }),
  );

  assert.equal(first.code, "E_CDP_UNAVAILABLE");
  assert.equal(second.code, "E_CDP_UNAVAILABLE");
  assert.equal(probes, 1, "the browser is asked once, not once per acquired tab");
  assert.equal(rig.session.info()?.ownedTargets.length, 1, "the refused acquire opens no second tab");
});
