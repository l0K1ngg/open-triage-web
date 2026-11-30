# Verification — Open Triage Web

Entry for the Open Agentic Web Challenge (Devpost: https://cognizant-agenticweb.devpost.com/,
deadline 2027-01-11 16:00 UTC). Verified 2026-11-30 in
`~/workspace/open-agentic-web-challenge/`, on the build VM (Node 24, Chromium 157
via `/opt/hatch/bin/hatch-chromium-sandbox`). Pinned "today" for the sample
tasks is 2026-11-30; scores are date-dependent (overdue points).

How to reproduce every check below:

```sh
cd ~/workspace/open-agentic-web-challenge
node tests/validate.mjs        # Node suite (no browser)
node tests/browser.test.mjs    # jsdom suite (real page, simulated DOM)
node tests/chrome.test.mjs     # real headless Chromium via CDP — see "Chrome" below
node serve.mjs                 # manual: http://127.0.0.1:8080/ and http://127.0.0.1:8081/
```

## 1. Node suite — `tests/validate.mjs`: 41 passed, 0 failed

Run 2026-11-30 after the final `serve.mjs` change; exit code 0.

- Public files served with `Access-Control-Allow-Origin: *` on both origins.
- Manifest / network / links shapes match the spec's §3.3 file layout
  (`agent-manifest.json`, `agents/open_triage.network.json`, `links.json`).
- Validation accepts the shipped network and rejects: duplicate agent name,
  unknown tool reference, missing description, empty tools array.
- All six sample-task scores, verified against the scoring rules in
  `runtime/agents.js` (pinned date 2026-11-30):
  TASK-1 **71 High**, TASK-2 **14 Low**, TASK-3 **8 Low** (injection detected),
  TASK-4 **24 Low** + BLOCKED, TASK-5 **32 Low**, TASK-6 **20 Low**.
  Ranking: TASK-1, TASK-5, TASK-4, TASK-6, TASK-2, TASK-3.
  Unassigned top: TASK-1 (71), TASK-6 (20). Peer: PEER-1 **63 High**,
  PEER-2 **4 Low**.
- Full network runs over real HTTP: "Triage TASK-1" → 71/100 High with a
  structured score; ranking starts with TASK-1 with an unassignedTop section;
  the TASK-3 draft flags the injection and quotes the evidence line;
  the peer call returns the helper answer; unknown task TASK-99 is reported
  as missing, not invented.
- Peer protocol: declined consent returns a decline message with no iframe
  created; closed peer policy denies a non-listed origin; an unknown peer
  network name fails instead of picking another network; an over-budget run
  (max_steps=1) stops with a visible error; a missing required argument is
  rejected.
- BYOK: a missing key stops a model call with a clear setup error.
- LLM loop against a mock OpenAI-compatible server (inline, port 8092) calls
  `website_score_task` and returns 71/100.

Two early test-expectation mistakes were found and fixed during verification
(the tests were wrong, not the site): TASK-4 is 24, not 20, because it also
gets +4 for having no comments; PEER-1 is 63, not 71, because it blocks
nothing.

## 2. Browser suite (jsdom) — `tests/browser.test.mjs`: 18 passed, 0 failed

Run 2026-11-30; exit code 0. jsdom 26 lives in `/tmp/oaw-jsdom` (39 packages)
so the project itself stays dependency-free. Loads the real `index.html`,
`app.js`, `runtime/*.js` and serves them over HTTP from `serve.mjs`.

Covers the real page end to end: boot, 6 task rows, ≥4 sample chips,
deterministic-mode line, triage 71/100 with score card and 7 factors, ranking
table with TASK-1 first and 6 rows, draft flags the TASK-3 injection with
evidence, Save button offered, a write asks for confirmation first, the draft
is saved after confirmation, the peer consent dialog names the origin,
declined peer contact returns a decline message, unknown task reported as
missing, and no console/jsdom errors during the session.

Two jsdom quirks were worked around in the test harness, not the site:
Node `fetch` needs absolute URLs (the harness resolves relative URLs against
the document URL), and jsdom's `AbortSignal` is a foreign realm object to
Node fetch (the harness strips `signal`).

Known gap: **jsdom does not deliver `postMessage` between a parent window
and an iframe** (proven with a minimal same-origin srcdoc test — even the
iframe's own hello message never arrived). So the allow-path peer call
(consent granted → iframe bridge runs the peer network → answer returns) is
NOT covered by the jsdom suite; the decline path is covered there, and the
allow path was meant to be covered by the Chrome suite.

## 3. Real-browser suite (Chrome) — `tests/chrome.test.mjs`: BLOCKED, not passed

The harness is built and drives real headless Chromium via CDP over the
debugging pipe (JSON + NUL over stdio fds 3/4, no WebSocket). It covers the
same checks as the jsdom suite plus the real iframe-bridge peer call with
consent allowed. It does not pass yet, and the failure is environmental,
not a site bug — the page never loads in the sandboxed browser:

- First run hung silently for ~18 minutes: the sandboxed Chrome exited
  immediately (exit 127) because the sandbox requires the `--user-data-dir`
  to already exist, and the test had just `rm -rf`'d it. Fixed in the test:
  the profile dir is now created before launch. The test also had no timeout
  on CDP calls, so a missing reply hung forever; every CDP call now has a
  30 s timeout and there is a 150 s watchdog that fails loudly.
- After those fixes the test connects (Target.createTarget, attach, evaluate
  all work), but the page never renders: the document is Chrome's error page
  (`chrome-error://chromewebdata/`, title is the bare hostname, no
  `boot-status` element, no scripts loaded). `Network.loadingFailed` reports
  `net::ERR_CONNECTION_REFUSED` for `http://127.0.0.1:8080/`.
- Root cause: `hatch-chromium-sandbox` runs Chrome with `--unshare-net` — the
  browser has no network namespace at all, so loopback is empty and nothing
  listens on 127.0.0.1:8080 inside it. Chrome bypasses its SOCKS proxy for
  loopback destinations, so the local server is unreachable from the sandbox.
- Workarounds tried and their outcomes:
  - `--proxy-bypass-list=<-loopback>` — no effect (the sandbox appends its
    own proxy flags after the test's, and the bypass still applies).
  - `http://htch-runtime:8080/` (`htch-runtime` is in the cell's read-only
    `/etc/hosts` as 127.0.1.1, a non-`localhost` name) — still
    `ERR_CONNECTION_REFUSED`: Chrome treats any 127.0.0.0/8 address as
    loopback and bypasses the proxy. (Also required `serve.mjs` to bind
    `0.0.0.0` instead of `127.0.0.1`; that change is kept — see §5.)
  - `http://198.19.0.2:8080/` (the VM's own veth address, non-loopback) —
    `net::ERR_INTERNET_DISCONNECTED`: Chrome now tries the sandbox proxy,
    but the proxy is unreachable from this shell — the sandbox expects the
    proxy socket named by `HATCH_CHROMIUM_SANDBOX_PROXY_SOCKET`, which is not
    set in this environment, so no proxy bridge is available to it.
    Confirmed by a control run: even `https://example.com` fails the same
    way (`ERR_INTERNET_DISCONNECTED`) from a shell-launched sandbox, and no
    proxy socket exists under `/run/hatch/` — the socket is only provided to
    the runtime's own browser tasks, not to this shell. So the sandboxed
    browser launched here has no network at all; the failure is not
    specific to loopback or to this site.
- What this proves and what it does not: the CDP pipe transport and the
  harness work (the browser launches, targets attach, evaluation runs).
  The site itself is not implicated — the same server answers `curl` with
  200 on both ports, and the jsdom suite renders the real page over the
  same server. What remains unverified is exactly one thing: **the page
  rendering and the iframe-bridge peer call inside a real browser**.
  To run it, launch the test from an environment where the sandboxed
  Chromium can reach the dev server (e.g. a shell with
  `HATCH_CHROMIUM_SANDBOX_PROXY_SOCKET` set, or an unsandboxed Chrome), or
  serve a copy of the site from a public HTTPS origin and repoint the peer
  URL in the network/manifest files, which is the same repointing deployment
  requires anyway.

## 4. Manual checks

- `curl http://127.0.0.1:8080/agent-manifest.json` → 200, valid JSON;
  `curl http://127.0.0.1:8080/agents/open_triage.network.json` → 200.
  Same on port 8081 for the peer site.
- `node serve.mjs` serves the main site on 8080 and the peer site on 8081
  with CORS `*` on the public agent artifacts.

## 5. Changes made during verification

- `serve.mjs`: binds `0.0.0.0` instead of `127.0.0.1` (the site is still a
  local dev server; the log line still prints the 127.0.0.1 URL). Needed so
  the server is reachable under the machine's other loopback names.
  Node and jsdom suites re-run after this change: still 41/41 and 18/18.
- `tests/chrome.test.mjs`: creates the Chrome profile dir before launch,
  30 s timeout on every CDP call, 150 s watchdog that fails loudly instead
  of hanging.

## 6. Known limits (not verified)

- Real-browser rendering and the real iframe-bridge peer call (see §3).
- No MCP server is bundled; the manifest declares
  `agent_mcp.available: false` and grounded capabilities are the registered
  local site actions, which spec §6 accepts as the alternative to MCP.
- The LLM loop was verified only against a mock OpenAI-compatible router,
  not a real provider.
- The peer URL is localhost-only (`http://127.0.0.1:8081/peer_triage`) until
  repointed to a public HTTPS URL for deployment, along with `allowed_peers`
  in both manifests; the peer protocol requires HTTPS in production.
- Nothing has been deployed publicly, no repo created, nothing registered
  or submitted on Devpost, no video recorded — those are later steps.

## 7. Deployment and the subpath fix (2026-11-30, after §1–§6)

- Deployed: main site → GitHub Pages at
  https://l0k1ngg.github.io/open-triage-web/ (public repo
  `l0K1ngg/open-triage-web`, Pages: main branch, `/(root)`); peer site →
  jsDelivr CDN at `https://cdn.jsdelivr.net/gh/l0K1ngg/open-triage-peer@main/`
  (public repo `l0K1ngg/open-triage-peer`) as the second origin. `deploy.sh`
  copies the tree, rewrites the localhost peer URLs to these production
  URLs, and pushes (clone → replace contents → push, so repeat deploys
  work). A fine-grained PAT "Open Triage push" (expires 2026-12-30,
  Contents read/write on both repos) was created for the push; its value is
  in Li's Gmail (subject "github token open triage", 2026-11-30 16:14).
- Live check (cloud browser, real Pages site) found a base-path bug:
  `app.js` and `bridge/bridge.js` used `window.location.origin + '/'` as the
  site base, so on Pages the network file was requested from the domain
  root (`https://l0k1ngg.github.io/agents/open_triage.network.json` → 404)
  and the chat never loaded; the peer call never ran either. Files
  themselves all loaded (manifest, network JSON, peer manifest on jsDelivr).
- Fix: resolve the site base against the page's own directory —
  `new URL('./', window.location.href)` in `app.js`, `new URL('../',
  window.location.href)` in `bridge/bridge.js` (it lives at `/bridge/`).
  Synced to `peer/bridge/bridge.js` with `scripts/sync-shared.mjs`.
  Local suites re-run after the fix: still 41/41 and 18/18 (jsdom had to be
  reinstalled to `/tmp/oaw-jsdom` first — `/tmp` does not persist).
  Re-pushed both repos (main 355d99c, peer d9c1ef3); live re-verification in
  a real browser was running at the time of writing.
- Live re-verification (16:29–16:33 AEDT) confirmed the fix: network loads,
  "Triage TASK-1" answers 71/100 High with the correct factors, and the
  "Call this network" address is the full
  `https://l0k1ngg.github.io/open-triage-web/open_triage`. BUT the peer
  call still timed out three times ("Peer at https://cdn.jsdelivr.net did
  not answer in time."). Root cause found by header check: jsDelivr serves
  `.html` as `Content-Type: text/plain` (plus `nosniff`), so the peer
  bridge page never executes as HTML in the iframe and never answers the
  ping. jsDelivr is fine for the peer's JSON files but cannot host the
  bridge page. Fix in progress: move the peer site to Netlify (free tier,
  serves `.html` as `text/html`), then repoint the main site's peer URL to
  the Netlify address and re-verify the peer call.
- Peer moved to Netlify: https://superlative-tartufo-982fd3.netlify.app
  (team "xiaoxiaokewei's team", deploys from repo `l0K1ngg/open-triage-peer`
  main branch). Main site repointed to it (main c86ed97). Live check then
  showed the peer call failing differently — "Failed to fetch" at the
  manifest-fetch step, not a timeout. Two causes, both fixed and
  redeployed (main d417695, peer e452258):
  (a) the repoint push had overwritten the peer manifest's `allowed_peers`
  back to localhost (the fresh staging script forgot that rewrite);
  corrected to `["https://l0k1ngg.github.io"]`;
  (b) Netlify sends no CORS headers by default, so the main site's
  cross-origin fetch of the peer manifest was blocked; added
  `peer/_headers` (`/*` → `Access-Control-Allow-Origin: *`). Verified
  live on Netlify: manifest `allowed_peers` is the Pages origin and both
  the manifest and bridge.html carry `Access-Control-Allow-Origin: *`
  (bridge still `text/html`). Live peer-call re-verification was running.
- Live re-verification (17:16–17:20 AEDT) showed the manifest fetch now
  succeeds (no CORS errors in the trace) but the peer call still timed out
  at the bridge step. Root cause: a deadlocked handshake — the bridge only
  answers `peer-ready` to a `ping`, but the caller (`app.js`
  `createPeerFrame`) never sent a `ping`; it only listened. No test ever
  covered the allow-path peer call through the iframe, so this was never
  caught. Fix: send `{ type: 'ping' }` on the iframe `load` event in
  `app.js`. Local suites re-run: still 41/41 and 18/18. Re-pushed main
  (0396e4f; peer unchanged); confirmed the live Pages app.js contains the
  fix. Live peer-call re-verification was running.
