# SPEC — pi-chrome-search v2

**Status:** normative. This file, not the code, defines the product. `AGENTS.md` says how to work, `docs/*.md` are
generated reference, not a source of truth. On conflict: SPEC wins, and the losing file is fixed in the same PR.

Requirement ids (`S#.#`) exist so tests, commits and reviews can name what they prove. `MUST` / `MUST NOT` are normative;
`SHOULD` is waivable only by owner approval recorded in §15.

---

## 1. Product

Free web search and page reading for pi, performed in the user's **own visible Chrome**: same profile, same cookies, same
IP, no keys, no paid search API, no bundled or headless browser, no automation profile, no fingerprint spoofing, no
captcha solving.

The whole value is the loop **search → read → cite**. v1 shipped the first half only.

**Non-goals** (do not implement, do not add a config key for): headless/CI browsing, scraping at scale, proxy or VPN
rotation, captcha services, cookie export/import, telemetry, hosted/remote execution, "search API" wrappers of any kind.

## 2. Who the user is

An interactive pi session acting for a human who is present at the machine and can click once (CDP Allow) or solve a
captcha. Every design choice assumes **a human is watching the window**. An unattended long-running job is out of scope;
if the human is absent, the product must say so through `E_WALL` / `E_CDP_AWAITING_ALLOW`, never by working around them.

## 3. Tools and reachability

Five tools, one contract:

| tool | exposure (target) | purpose |
|---|---|---|
| `web_search` | `direct` | SERP results + native AI summary |
| `web_read` | `direct` | one page as compact Markdown, paged |
| `image_search` | `deferred` | image tiles; optional real image blocks |
| `web_research` | `deferred` | search → read → claims with citations |
| `web_doctor` | `deferred` | diagnose CDP/lock/window/engines; safe fix |

- **S3.1 Reachability is invariant.** Every registered tool MUST be callable by the model in a stock install
  (`pi install npm:pi-chrome-search`, no settings edits, no `--tools`). `deferred` exposure is allowed only when the
  extension itself guarantees that the discovery tool (`tool_search`) is active; if that cannot be guaranteed on the
  running pi, the tool MUST be registered `direct` instead. This is v1's central defect and the reason this spec exists:
  four of five tools were unreachable.
- **S3.2 Tested, not assumed.** A unit test enumerates the registered tools through the same path the session uses and
  asserts reachability for both branches (discovery tool present / absent). "Exposure looks right" is not evidence.
- **S3.3 Prompt budget.** Descriptions sum to ≤1200 characters and each is ≤350, enforced by a test: reachability plus a
  cheap prompt is exactly the trade this product makes.
- **S3.4 Discoverability.** `web_search`'s description names the two direct tools and what they return; an agent that only
  reads declared tool descriptions must still be able to do search → read.
- **S3.5 Results are readable.** Every emitted result URL is either resolved to a real destination or explicitly marked
  `unresolved` (S7.4), so a result can always be handed to `web_read`.
- **S3.6 Search operators.** `web_search` passes `q` verbatim and declares `promptGuidelines` teaching the operators that
  actually narrow results: quoted phrases, `-term`, `OR`, `site:`, `filetype:`, and date narrowing where the engine
  supports it (Google `after:`/`before:`, Yandex `date:`). Guideline text ≤400 chars. There is no tool-level date filter
  (SPEC D2), so the model narrows in the query.
- **S3.7 Action first, config second.** No description or guideline tells the model to inspect `web-search.json` before
  calling: naming an engine attempts it, a disabled one returns the S4.7 hint (key + file), so config is read only on
  error or request; `web_doctor` advertises and prints that path, so an agent can edit the config without a hunt.

## 4. `web_search` contract

Arguments: `q` (required, non-empty after trim, ≤500 chars), `n` 1..10 (default `search.n`), `engines` `auto | id | id[]`
(max = every registered id, `auto` = the primary engines only, first that works), `summary` boolean (default true), `page`
≥1, `format` `md|json`.

- **S4.1 Merge semantics.** `auto` and a single id mean "first engine that works, stop at the first success"; an explicit
  list means "coverage set": merge, dedupe, and report per-engine counts. A failed engine inside a coverage set MUST
  appear as `perEngine[id]=0` plus its code in `failedEngines`.
- **S4.2 Support matrix.** Each argument × engine is honoured or reported (S7.1). Target matrix:

  | argument | google | duckduckgo | yandex | avito (special) | ozon (special) |
  |---|---|---|---|---|---|
  | `n` | yes | yes | yes | yes | yes |
  | `page` | yes | **flag** (no pagination) | yes | yes (`&p=`) | yes (`&page=`) |
  | `summary` | AI Overview | Search Assist | Alice/Neuro | **flag** (no AI block) | **flag** (no AI block) |
  | `site:`/`filetype:`/quotes | passthrough | passthrough | passthrough | passthrough | passthrough |

  `flag` means the result carries `ignored: {"page": "duckduckgo"}` and the README documents it. A silently
  ignored argument is a defect, not a shortcut. Date narrowing is a query operator (S3.6), not an argument:
  `&tbs=qdr=` and `&df=` are not part of the surface.
- **S4.3 AI states.** `answer` (≥200 chars of prose, label/echo stripped), `lead` (block present, no answer), `none` (no
  block). Re-checked at render, so an adapter cannot smuggle a short "answer". `details.ai` is true only for `answer`.
- **S4.4 Empty is failure.** A SERP with zero organic results is `E_EMPTY`, neither cached nor a success; a coverage set
  continues to its next engine.
- **S4.5 Cache.** Key covers `engine,query,n,page,lang,region,summary`; hits are labelled `cached:true`, cost no live
  request, and never change semantics. A cache hit is not a lie: TTL is reported in `details` when it is material.
- **S4.6 Output caps.** Markdown ≤`search.outputMaxChars` (default 2500) exactly; summary ≤`search.summaryMaxChars`
  (1200); snippet ≤`search.snippetMaxChars` (140). JSON is capped the same way; counts in `details` describe the emitted
  text, never the plan.
- **S4.7 Engine classes.** Every id is `primary` (a general web SERP) or `special` (one site: avito, ozon). `auto` walks
  primary engines only; a special engine is reachable **only** by naming it, and a disabled one fails with `E_UNSUPPORTED`
  whose hint names the real key **and** file (`config.engines.<id>.enabled` in `web-search.json`), so an agent can enable
  it on request. `ENGINE_CLASS` is the single source the tool docs, registry and matrix read.

## 5. `web_read` contract

Arguments: `url` (public http/https), `offset` ≥0 (default 0), `maxChars` ≥1 (default `read.defaultMaxChars` 6000, ceiling
`read.maxCharsCeiling` 20000, clamped and reported), `format` `md|text`.

- **S5.1 Readiness.** A page is ready when `readyState ≥ interactive` **and** the document yields a text floor (≥200
  chars) or `readyState = complete`, with a soft 2.5 s deadline inside the call budget. No fixed sleeps; no
  `loadEventFired` dependency.
- **S5.2 Thin is its own failure.** A document with no extractable text is `E_EMPTY_PAGE` with an artifact and a hint that
  the page may render client-side. `E_PARSE` is reserved for adapter canary failures (S9.3).
- **S5.3 SSRF.** Only public `http(s)`; reject credentials, loopback/private/link-local/CGNAT/multicast literals, and
  hostnames that resolve to them. Re-check the landed URL after navigation and on redirect. Failure is `E_BLOCKED_URL` at
  stage `read`, hint names the reason, never echoes credentials.
- **S5.4 Stability.** The document URL is captured before and after extraction; a change is `E_NAVIGATION_MISMATCH`, not a
  stranger's page.
- **S5.5 Paging.** `nextOffset`, `totalChars`, `truncated`, `clamped` are exact for the emitted text; an offset past the
  end is `E_OFFSET_RANGE` naming the range.
- **S5.6 PDF ladder.** In-tree parser over bytes fetched through Chrome → optional installed `pdftotext`/`mutool` behind
  `capability()` → `E_PDF_SCANNED` (no text layer) or `E_PDF_UNSUPPORTED`. Bounded by `read.pdfMaxBytes`; the slot is
  released after a PDF read.
- **S5.7 Read slots.** `read.pool` 1..3; each slot owns one tab and one exclusive lock. A read never navigates an engine
  tab.

## 6. `image_search`, `web_research`, `web_doctor`, special engines

- **S6.1 `image_search`**: `q`, `n` ≤12 (default 4), `engine` `google|yandex`, `attach` boolean or `"bytes"` (≤4 real
  image blocks, ≤`image.attachMaxBytes` each). Reports `pageUrlKind` (`page` for Google tiles, `image` for Yandex) so a
  caller knows what the URL points to. Every selector has a fixture (v1 had none).
- **S6.2 `web_research`**: `q`, `budget` `quick|normal|deep` = 1 search + 2 reads / 2 + 4 / 4 + 8. It MUST NOT exceed its
  budget, MUST cite a URL for every claim, MUST NOT invent or paraphrase-inside-quotes, and MUST report the budget it
  spent. Page selection is deterministic (merge order, dedupe, top-N): no quality gate decides what to read (SPEC D1), and
  no model provider is called at all (S11.5).
- **S6.3 `web_doctor`**: `probe` (default true), `fix` (default false). Safe fix set: reconnect, release owned tabs, prune
  artifacts, reclaim a stale lock; it MUST NOT kill, restart or close anything the extension did not open.
  `readOnlyHint:false` (S9.6). A config-disabled engine is `verdict:"disabled"` and does **not** degrade the report
  (turning it off is a choice; a probe that was requested but produced no evidence still does).
- **S6.4 `avito` (special engine).** Marketplace listings, enabled by `engines.avito.enabled` (default `false`), located
  by `engines.avito.location` — a **URL path slug** (`all`, `moskva`, `kaluga`; `all` = every region, and Avito offers
  nearby regions with delivery itself). URL `https://www.avito.ru/<location>?q=<q>[&p=<page>]`, 1-based `p`. Typed path:
  home `https://www.avito.ru/<location>/`, box `input[data-marker="search-form/suggest/input"]` (`maxlength=100`: a longer
  query is not typed), Enter, and the warm-up must use the configured region (`homeUrlFor`). Extraction reads the
  `data-marker` contract (`item`, `item-title`, `item-price-value`, `item-specific-params`, `item-location`, `item-date`),
  strips the ranking parameters (`context`, `cd`, `slocation`) from the link, and reports price/location/age as card facts
  (D13). `summary` is flagged; a no-match query returns *similar* listings and says so (`notice` → a `note:` line), never
  as matches (S7.6). The gate names the captcha widget too, because a wall has no results node: a settle that cannot
  succeed must end at once so the wall is reported, not a timeout.
- **S6.5 `ozon` (special engine).** Marketplace goods, enabled by `engines.ozon.enabled` (default `false`), no
  locale/region key (Ozon's city is a cookie-backed UI choice, so a URL key would be a phantom, S7.5). URL
  `https://www.ozon.ru/search/?text=<q>[&page=<page>]`, 1-based; Ozon may answer with a semantic redirect to a predicted
  `/category/…` page, which is the same result set, not a failure. Typed path: home `https://www.ozon.ru/`, box
  `input[name="text"]` (`maxlength=255`). Extraction reads `.tile-root` cards (`tsBody500Medium` title,
  `tsHeadline500Medium` price, the two `tsBodyControl300XSmall` score/count leaves told apart by shape), strips every
  query parameter from a `/product/` link (attribution state) and reports price/score/count as facts (D13); a tile has no
  description, so the snippet stays empty. The gate is the results chrome, never a bare card: the home page renders 20
  cards of its own. `summary` is flagged, a zero-match answer is labelled `notice` (S7.6), and the wall markers are
  defensive (D14) with the captcha widget in the gate so a wall reports at once (D5).

## 7. Honesty

- **S7.1 Honour-or-flag.** Every accepted argument is honoured, or the result says `ignored: {<arg>: <engine|reason>}`. No
  silent narrowing: a "weekly" search that was not filtered is a lie with a straight face.
- **S7.2 Details describe output.** `results`, `ai`, `aiChars`, `perEngine`, `chars`, `truncated`, `cached` are computed
  from the emitted text (post-fit), never from the plan.
- **S7.3 Labels are state.** `ai:lead`/`ai:no`/`ai:yes` are three distinct outputs; a gated or withheld block is
  `lead`/`none`, never an empty "answer".
- **S7.4 No fabricated links.** An unresolved wrapper stays the wrapper and is marked; a tracking parameter stripped from
  a URL is stripped from the link the user will click, not just from display.
- **S7.5 No phantom features.** A documented key, argument, flag or command either works or does not exist. v1 shipped
  five config keys and a `launch` mode that no code read; that is a defect class.
- **S7.6 Honest degradation.** A fallback path (e.g. keyless HTTP) is labelled `degraded:true`; a page that answers with a
  *different* result set (Avito's "similar listings") gets an adapter-authored `notice` — our constant, never page text,
  so a SERP cannot inject prose into it.
- **S7.7 Card facts are reported, not invented.** Price/availability/rating/location shown outside the snippet go into
  `SerpItem.facts`, rendered after it; whole facts are dropped past the cap (never a half-cut price), and only for a
  selector with a fixture (S13.4). Recognition is by shape — a leaf that is only a price, a label shaped `<score> … 5` —
  not by a locale's words or a currency's name.

## 8. Time

- **S8.1 One deadline per call.** `search.budgetMs` (default 60000), `read.budgetMs` (default 30000), research = sum of
  its searches and reads, capped by `research.budgetMs` (default 300000). Every stage derives its deadline from the
  remaining budget; exhaustion is `E_TIMEOUT` with `stage:"budget"` and an artifact.
- **S8.2 Arithmetic is a test.** For every shipped default (n, engines, summary, page) the documented worst case MUST be ≤
  the budget: `pacing + settle + aiWait + link resolution + extraction`. The test computes it from the constants, so a
  later default change cannot silently break the promise.
- **S8.3 Link resolution is bounded.** `/goto` resolution runs with concurrency (default 3) and a total deadline, not 10
  sequential 5 s requests (v1: up to 50 s on one SERP).
- **S8.4 A user interaction is not a hang.** Waiting for the CDP Allow click is `E_CDP_AWAITING_ALLOW` (retryable, 60 s,
  one desktop notification), reported, not absorbed; the budget starts once up.
- **S8.5 Bounded walls.** A wall is reported at once: no automatic re-navigation, no wait-for-human loop (see D5).

## 9. Errors

- **S9.1 Shape.** Every failure is `code`, `stage`, `retryable`, `hint`, optional `engine`/`wall`/ `artifact`. No bare
  `Error("failed")` reaches the agent.
- **S9.2 Hints are executable.** Anything a hint tells the user to do must exist: a real key, a real command, a real file
  (v1 named a timeout that had no knob and a flag that was already off).
- **S9.3 Taxonomy is disjoint.** `E_PARSE` = our canary failed; `E_EMPTY_PAGE` = nothing readable rendered; `E_WALL` =
  captcha/consent/blocked; `E_BLOCKED_URL` = SSRF refusal. One situation, one code.
- **S9.4 Artifacts.** Every page-state failure (parse, empty, wall, blocked-after-navigate, mismatch) leaves `page.html`,
  `page.txt`, `meta.json`; retention by count and bytes.
- **S9.5 Code set is closed and proven.** A test asserts: every code thrown in `src/` is documented and every documented
  code is either exercised by a test or marked `reserved` with a reason.
- **S9.6 Annotations are true.** `readOnlyHint` is false for anything that navigates the user's browser, types, spends a
  quota or writes a file. `idempotentHint` only where a repeat is observably free (cache hit) — which `web_search` is not.

## 10. Rates and politeness

- **S10.1** Per-engine pacing with jitter (google 2.5–5 s, ddg 2–4 s, yandex 5–9 s, avito and ozon 6–12 s — the two
  marketplaces are the most aggressive anti-bot of the five). No daily caps, no `E_RATE_LIMITED`: politeness is pacing,
  not a counter (SPEC D8).
- **S10.2** One in-flight live search per engine across the whole session, one writer per tab. Parallel pi tool calls
  queue on a per-tab lock; they never type into one box concurrently.
- **S10.3** No loops around a wall, no retry storms, no probe loops. Doctor probes at most once per engine per gate.
- **S10.4** Live smoke: one query per enabled engine, `n=2`, one run, no retries; a wall is a stop-and-ask, not a failure
  to work around. A disabled special engine (avito, ozon) is not part of the default smoke; enabling one adds exactly one
  query to the run.

## 11. Security and privacy

- **S11.1** Attach only; never write `~/.config/google-chrome/**`; never copy or decrypt cookies; never export a profile.
- **S11.2** Nothing leaves the machine except the search/read traffic the user already makes. No telemetry, no crash
  reporting, no "usage" endpoint.
- **S11.3** Artifacts and `decisions.jsonl` stay local, are directory-mode private, contain no cookies and no auth
  headers.
- **S11.4** Fixtures are sanitized (no identity, tokens, IPs, personal queries) and reviewed as data.
- **S11.5** No classifier, no rules gate, no page-quality score: the quality layer is deleted, not disabled (SPEC D1).
  Search and read traffic never goes through any third-party provider. The SSRF guard is a security boundary, not a
  quality gate, and stays.

## 12. UX of the visible window

- **S12.1** The window opens on demand: the first tab is created with its own page (`createTarget(url,
  {newWindow:true})`), later tabs join it (placement verified by `Browser.getWindowForTarget`); never `about:blank`.
- **S12.2** The newest tab we opened stays in front until another is created or released; `window.focus` only decides
  whether opening one raises it. There is no hand-back.
- **S12.3** Tabs we did not open are never closed; a tab or a whole window the user closed is forgotten and recreated on
  the next acquire (`tab_lost`), never reported as an error.
- **S12.4** A wall surfaces the window and leaves the page for the human; no focus is stolen mid-solve.
- **S12.5** No home screen and no announcement channel: a tab shows the page the tool asked for, status lives in the tool
  result and `/web-doctor`; `navigator.webdriver` is probed once, on the first tab opened.

## 13. Config, docs and tests

- **S13.1** One schema, strict: unknown key, wrong type or out-of-range value is `E_CONFIG` naming the path. Env overrides
  are listed and applied after the file. `web-search.json` stays optional.
- **S13.2** No dead keys: every leaf of the default config is read by production code. Enforced by an audit rule (dotted
  path resolves to an access outside the config module) and by tests that change the key and observe the behaviour. The
  `reflex.*`, `captcha.*` and `engines.*.dailyCap` blocks are deleted (SPEC §15) and do not come back as configuration.
- **S13.3** `docs/config.md` is generated from the schema (defaults, ranges, env) and CI fails when it differs from
  generator output. Hand-written tables drift; v1's did.
- **S13.4** `docs/engines.md` lists every selector and its fixture; a selector without a fixture fails the audit. Images
  included (v1 gap).
- **S13.5** Tests are offline by default, deterministic, and must not touch Chrome, DNS outside the injected resolver, or
  the user's home. Live tests are opt-in and run once.
- **S13.6** Decisions that change a public contract (tool surface, error codes, config keys, defaults, budgets) are
  recorded in §15 with an owner approval date; without one it is a proposal.
- **S13.7** No evidence/apparatus directories in the tree; live-run evidence goes into the PR body.

## 14. Acceptance (product level)

- **A1** Fresh install, untouched settings: the model sees `web_search` and `web_read`, searches, reads the top result,
  and gets an AI answer or an honest `lead`/`none`.
- **A2** `web_search` with `engines:["google","duckduckgo","yandex"], n:5` returns merged, deduped results within
  `search.budgetMs`, with per-engine counts and an `ignored.page` flag for DuckDuckGo.
- **A3** A captcha page yields `E_WALL`, an artifact, the window surfaced, and no automatic retry.
- **A4** `web_read` on a JS-rendered page either returns text or `E_EMPTY_PAGE` with an artifact — never a misleading
  empty success and never `E_PARSE`.
- **A5** `npm run lint && npm test` green; `node src/cli/doctor.ts --json` validates against a schema file that exists in
  the tree, and reports the version in `package.json` (single source).
- **A6** Every config leaf is used; generated docs/config.md matches; no `mode`, no dead key.
- **A7** No hard-rule violation in the audit, and the audit checks values (not just substrings).
- **A8** Live smoke recorded for three engines (engine, query class, `ai:yes/lead/no`, chars, latency) in the PR that
  touches an adapter.

## 15. Decisions (settled)

Owner decisions, 2026-11-13; the rationale lives in the requirements they change. Changing one requires owner approval.

- **D1** Classifier and all built-in quality gates deleted; no rules layer either.
- **D2** No `freshness` argument; the agent narrows with query operators, taught by `promptGuidelines`.
- **D3** `web_search` + `web_read` direct; the rest deferred with guaranteed discovery, `direct` fallback.
- **D4** In-place rewrite on `feature/v2-rewrite`, one phase per PR.
- **D5** Wall is immediate: no retry, no wait; the human solves and retries.
- **D6** Yandex last in `auto`; an explicit list is honoured as given.
- **D7** Budgets 60000 / 30000 / 300000 ms; descriptions ≤1200; operator guideline ≤400.
- **D8** No daily caps, no persisted rate state, no `E_RATE_LIMITED`; pacing + one in-flight per engine.
- **D9** v2.0.0 (breaking surface, config and error taxonomy).
- **D10** *(recovered from the code; never recorded)* `auto` = primary engines in canonical order google → duckduckgo → yandex.
- **D11** Engine classes (owner, 2026-11-15): primary engines may appear in `auto`; special engines (one site, not the
  web) need explicit intent (`engines: "avito"`) — a marketplace listing is not an answer to "search the web".
- **D12** Avito is a special engine: `enabled:false`, `location:"all"` (Avito's all-Russia slug; `rossiya` redirects to
  it), no AI block (`summary` flagged), typed warm-up on the configured region's home, pacing 6–12 s. The disabled hint
  names `config.engines.avito.enabled` and the config path: the workflow is a user asking their agent to enable it.
- **D13** Card facts (`SerpItem.facts`, S7.7) and `RawSerp.notice` (S7.6) are additive: price/availability/rating/location
  are short strings copied from the card, never composed. Avito: price/place/age; Ozon: price/score/count; Google: price + rating.
- **D14** Ozon is the second special engine (owner request, 2026-11-16): `enabled:false`, no region key, no AI block
  (`summary` flagged), warm-up on `https://www.ozon.ru/`, pacing 6–12 s, product links stripped of every query parameter.
  Its wall markup was **not** captured (provoking the firewall is forbidden), so those markers are defensive until the
  owner supplies a block-page capture.
- **D15** Tool guidance is action-first (owner request, 2026-11-14): describe a marketplace as "only when named", never
  "opt-in, enable it first", and have `web_doctor` advertise and print the config path — the old wording sent an agent
  hunting for the file (S3.7).
- **D16** No home screen (owner request, 2026-11-17): the anchor tab, `assets/anchor.html` and the announcement channel
  are deleted, with `window.panel`, `window.follow` and `window.idleMs`. The window opens with the first tab that needs
  it; every tab we open joins it and the newest stays in front until another is created. Ships as a patch, not a major
  (owner, 2026-11-17): three keys, no behaviour anyone depends on.

## Appendix — v1 defect ledger (why each requirement exists)

| v1 defect (verified on the branch point) | Requirement |
|---|---|
| 4 of 5 tools unreachable in a stock session (`tool_search` inactive) | S3.1, S3.2 |
| five config keys with no reader (`mode`, `cdp.profileDir`, `window.reuse`, `reflex.batchBackend`, `cache.gotoTtlMs`) | S7.5, S13.2 |
| DDG `freshness` silently ignored; argument deleted in v2 (SPEC D2) | S3.6, S4.2 |
| no total deadline; `/goto` up to 10×5 s | S8.1, S8.2, S8.3 |
| `E_PARSE` used for "page rendered nothing" | S9.3 |
| hints naming a non-existent knob / an already-off flag | S9.2 |
| `readOnlyHint:true` on a tool that types in the user's browser | S9.6 |
| docs claimed DDG `&s=`/`&df=`, 8 s settle on a 10 s adapter, "19 codes" for 18, a schema file that does not exist | S7.5, S13.3, S13.4 |
| `src/version.ts` stuck at 0.1.0 while the package is 0.1.1 | A5 |
| images adapter: 756 lines, zero fixtures, zero tests, zero docs | S6.1, S13.4 |
| page gate on by default and spending money in an "optional" feature | S11.5, SPEC D1 |
| daily caps on free engines, persisted state, `E_RATE_LIMITED` | S10.1, SPEC D8 |
| `web_read` documented as "marker settle" but extracted immediately | S5.1 |
