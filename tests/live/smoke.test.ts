/**
 * Opt-in live smoke (AGENTS §6, PLAN V7.5).
 *
 * `PI_CHROME_LIVE=1 npm run test:live` — one query per engine, `n=2`, one run
 * each, no retries, plus one read of a public page. A wall is reported as SKIP,
 * never as a failure: the user may be asked to solve a captcha, and hammering
 * the profile is exactly what the hard rules forbid. Without the env var every
 * test skips, so `npm test` never touches Chrome.
 *
 * The read is part of the smoke because a smoke of searches alone once hid a
 * read regression: a search recovers from a tab that reported itself ready too
 * early (it waits for a marker), a read does not. The live page cannot prove
 * that race deterministically — `tests/unit/navigate.test.ts` owns the guard —
 * but the read half of the product must at least be exercised once per run.
 *
 * This is also the honest replacement for the "3 engines, ai:yes/no, chars,
 * latency" table: it prints one line per engine in TAP output, and the line goes
 * into the PR body (S13.7: evidence never enters the tree).
 */

import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_AI_WAIT_MS } from "../../src/cdp/ai-wait.ts";
import { createSession, discoverEndpoint } from "../../src/session/index.ts";
import { loadConfig } from "../../src/config/index.ts";
import { createDefaultRegistry } from "../../src/engines/index.ts";
import { ENGINE_IDS, type EngineId } from "../../src/engines/types.ts";
import { createArtifacts } from "../../src/runtime/artifacts.ts";
import { createCache } from "../../src/runtime/cache.ts";
import { createSystemClock } from "../../src/runtime/clock.ts";
import { createLimiter } from "../../src/runtime/limiter.ts";
import { createLogger } from "../../src/runtime/log.ts";
import { createTools } from "../../src/tools/index.ts";

const LIVE = process.env.PI_CHROME_LIVE === "1";

/**
 * One neutral, engine-appropriate query per engine. Never personal, never a
 * wall bait. Avito is a marketplace, so a developer question would return the
 * "no exact match" fallback instead of a SERP; a plain product is the shape its
 * search actually has.
 */
const QUERY: Readonly<Record<EngineId, string>> = {
  google: "rust tokio select macro example",
  duckduckgo: "rust tokio select macro example",
  yandex: "rust tokio select macro example",
  avito: "iphone 13",
  ozon: "iphone 13",
};

/**
 * SPEC S10.4: one query per **enabled** engine. A disabled special engine
 * (avito ships off, D12) is not part of the default run; enabling it in config
 * adds exactly one query, without editing this file.
 */
function enabledQueries(): ReadonlyArray<{ engine: EngineId; q: string }> {
  const config = loadConfig({ env: process.env });
  return ENGINE_IDS.filter((id) => config.engines[id].enabled).map((id) => ({ engine: id, q: QUERY[id] }));
}

const MAX_OUTPUT_CHARS = 2500;

interface SmokeResult {
  ok: boolean;
  ai: boolean | null;
  aiState: string | null;
  aiWaitMs: number | null;
  aiChars: number | null;
  results: number | null;
  chars: number;
  ms: number;
  code?: string;
  wall?: boolean;
}

interface LiveToolSet {
  tools: ReturnType<typeof createTools>;
  connector: ReturnType<typeof createSession>;
}

/** One session and tool set per live test: the smoke shares nothing between runs. */
function liveToolSet(): LiveToolSet {
  const env = process.env;
  const config = loadConfig({ env });
  const stateDir = join(env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"), "web-search");
  const clock = createSystemClock();
  const log = createLogger({ path: join(stateDir, "decisions.jsonl"), clock });
  const connector = createSession({
    config,
    clock,
    log,
    discover: () =>
      discoverEndpoint({ ports: config.cdp.ports, ws: config.cdp.ws, timeoutMs: config.cdp.connectTimeoutMs }),
  });
  const deps = {
    config,
    engines: createDefaultRegistry(config),
    cdp: connector,
    cache: createCache({ maxEntries: config.cache.maxEntries, clock }),
    limiter: createLimiter({ config, clock }),
    artifacts: createArtifacts({ config, clock }),
    log,
    clock,
  };
  const tools = createTools({
    getDeps: () => deps,
    getDoctorDeps: () => {
      throw new Error("live smoke does not run the doctor");
    },
  });
  return { tools, connector };
}

/** A public page that does not care who reads it: the read path, not an engine. */
const READ_URL = "https://example.com/";

async function runOnce(engine: EngineId, q: string): Promise<SmokeResult> {
  const { tools, connector } = liveToolSet();
  const tool = tools.find((candidate) => candidate.name === "web_search");
  assert.ok(tool !== undefined);

  const started = Date.now();
  try {
    const result = await tool.execute("live-smoke", { q, engines: [engine], n: 2 }, undefined, undefined);
    const text = result.content.map((block) => block.text ?? "").join("");
    const failure = "isError" in result && result.isError === true;
    const details = result.details as {
      ai?: unknown;
      aiState?: unknown;
      aiWaitMs?: unknown;
      aiChars?: unknown;
      results?: unknown;
      code?: unknown;
      wall?: unknown;
    };
    return {
      ok: !failure,
      ai: typeof details.ai === "boolean" ? details.ai : null,
      aiState: typeof details.aiState === "string" ? details.aiState : null,
      aiWaitMs: typeof details.aiWaitMs === "number" ? details.aiWaitMs : null,
      aiChars: typeof details.aiChars === "number" ? details.aiChars : null,
      results: typeof details.results === "number" ? details.results : null,
      chars: text.length,
      ms: Date.now() - started,
      ...(typeof details.code === "string" ? { code: details.code } : {}),
      ...(details.wall !== undefined ? { wall: true } : {}),
    };
  } finally {
    await connector.releaseAll().catch(() => {});
  }
}

for (const { engine, q } of enabledQueries()) {
  test(`live ${engine}: one query, n=2`, { skip: LIVE ? false : "set PI_CHROME_LIVE=1 to run one live query per engine" }, async () => {
    const result = await runOnce(engine, q);
    // P8 gate format: `ai:|aiWaitMs|aiChars` so the evidence table is copy-paste.
    const line =
      `live ${engine}: ok=${String(result.ok)} ai=${String(result.aiState ?? result.ai)}` +
      `|wait=${String(result.aiWaitMs)}ms|chars=${String(result.aiChars)}` +
      ` results=${String(result.results)} output=${result.chars} ${result.ms}ms` +
      `${result.code === undefined ? "" : ` code=${result.code}`}`;
    console.log(line);

    if (result.wall === true || result.code === "E_WALL") {
      // The window is surfaced by the tool; the user solves it. Not a failure.
      return;
    }
    if (result.code === "E_CDP_UNAVAILABLE" || result.code === "E_BUSY") {
      return;
    }
    assert.equal(result.ok, true, `${engine} failed with ${result.code ?? "unknown"}`);
    // V8.3: `ai:yes` with under 200 chars of prose is a failure, not a pass.
    if (result.aiState === "answer") {
      assert.ok((result.aiChars ?? 0) >= 200, `${engine}: ai:yes with aiChars=${String(result.aiChars)}`);
    }
    // S8.1: the wait is bounded by `search.aiWaitMs`, with one poll/round trip
    // of overshoot; a page with no AI block should stop far earlier (grace).
    assert.ok(
      (result.aiWaitMs ?? 0) <= DEFAULT_AI_WAIT_MS + 1_000,
      `${engine}: aiWaitMs=${String(result.aiWaitMs)} exceeded the bounded wait`,
    );
    assert.ok((result.results ?? 0) >= 1, `${engine} returned no results`);
    assert.ok(result.chars <= MAX_OUTPUT_CHARS, `${engine} returned ${result.chars} chars, cap ${MAX_OUTPUT_CHARS}`);
  });
}


test(
  "live read: one public page, once",
  { skip: LIVE ? false : "set PI_CHROME_LIVE=1 to read one live page" },
  async () => {
    const { tools, connector } = liveToolSet();
    const tool = tools.find((candidate) => candidate.name === "web_read");
    assert.ok(tool !== undefined);

    const started = Date.now();
    try {
      const result = await tool.execute("live-read", { url: READ_URL, maxChars: 4000 }, undefined, undefined);
      const text = result.content.map((block) => block.text ?? "").join("");
      const details = result.details as { url?: unknown; finalUrl?: unknown; chars?: unknown; code?: unknown };
      const failed = "isError" in result && result.isError === true;
      const code = typeof details.code === "string" ? details.code : undefined;
      const line =
        `live read: ok=${String(!failed)} chars=${text.length} finalUrl=${String(details.finalUrl ?? "")} ` +
        `${Date.now() - started}ms${code === undefined ? "" : ` code=${code}`}`;
      console.log(line);

      // A blocked landing is a page-state answer for the owner to look at, not a
      // rate-limit problem: report it and stop. Never retry.
      if (code === "E_WALL" || code === "E_CDP_UNAVAILABLE" || code === "E_BUSY") return;
      assert.equal(failed, false, `read failed with ${code ?? "unknown"}`);
      assert.ok(text.length > 0, "the read returned no text");
      assert.ok(
        (typeof details.chars === "number" ? details.chars : 0) > 0,
        "the read reported zero extracted characters",
      );
    } finally {
      await connector.releaseAll().catch(() => {});
    }
  },
);
