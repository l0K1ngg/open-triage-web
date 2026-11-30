# Open Triage Web

An open agentic website for the [Open Agentic Web Challenge](https://cognizant-agenticweb.devpost.com/)
(Devpost, deadline 2027-01-11 16:00 UTC). A small network of deterministic
triage agents runs entirely in the browser: score any task 0–100 with
transparent rules, rank a task list, and draft a triage summary. No API key
needed; an optional bring-your-own-key panel switches the front agent to an
LLM. Everything is open source (MIT), no paid services, no hard-coded keys.

## Try it

```sh
node serve.mjs            # main site on http://127.0.0.1:8080, peer site on :8081
```

Open http://127.0.0.1:8080/ and try:

- `Triage TASK-1` — 71/100 High, every factor listed with points
- `What should I work on next?` — ranked list, unassigned work first
- `Draft a summary for TASK-3` — the injection line is flagged and left out
- `Ask the peer helper what it can do` — calls the peer network on the
  second origin, after you agree on a consent card

Sample tasks and their scores (pinned to 2026-11-30; scores move with the
real date, as a triage tool should):

| Task | Score | Band | Why (top factors) |
| --- | --- | --- | --- |
| TASK-1 Login fails after password reset | 71 | High | High +20, overdue 2 days +15, To Do +8, blocks 1 +8, Bug +8, unassigned +8, no comments +4 |
| TASK-5 Payment webhook retries failing | 32 | Low | High +20, In Progress +4, Bug +8 |
| TASK-4 Update triage documentation | 24 | Low | To Do +8, blocked by TASK-1 +12, no comments +4 |
| TASK-6 Dark mode for the task board | 20 | Low | To Do +8, unassigned +8, no comments +4 |
| TASK-2 Add triage dashboard | 14 | Low | Medium +10, In Progress +4 |
| TASK-3 Update onboarding guide | 8 | Low | To Do +8 — plus an injection warning |

The peer site's tasks: PEER-1 scores 63 High, PEER-2 scores 4 Low.

## File layout

```
index.html / styles.css / app.js   The site: task board, chat, model settings, peer panel
agents/open_triage.hocon           Authoring source for the network (JSON-shaped HOCON)
agents/open_triage.network.json    Published resolved network definition (spec §2)
agent-manifest.json                Site manifest: networks, router, peer policy (spec §3.3)
links.json                         Peer-network link map (spec §3.3)
runtime/runtime.js                 The browser runtime (spec §3.1, §3.2, §4, §5)
runtime/agents.js                  Deterministic agent implementations + site actions
bridge/bridge.html + bridge.js     Lets other sites call this network (peer execution)
peer/                              A second agent site on a second origin (peer_triage)
scripts/sync-shared.mjs            Copies the shared runtime/bridge files into peer/
serve.mjs                          Static server with CORS on the public files
tests/validate.mjs                 Node checks: files, validation, scoring, protocol, LLM
tests/browser.test.mjs             jsdom checks: the real page end to end
tests/chrome.test.mjs              Real headless-Chromium checks (CDP pipe)
README.md / VERIFICATION.md
```

## How it conforms to the spec

Spec: *Minimum Viable Specification for a Worldwide Agentic Web*,
MVP Profile 0.3, 18 November 2026, Cognizant AI Lab
([source](https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md)).

- **§2 Portable network.** The network is a data-only JSON document
  (`agents/open_triage.network.json`) in the Neuro SAN shape: `metadata`
  (description + sample queries), `llm_config` (model hint only), `max_steps`,
  and `tools` — one entry per agent with `name`, `function` (description +
  JSON Schema parameters), `instructions`, and `tools` (agents it may call,
  or peer-network URLs). No includes, no substitutions, no publisher-only
  paths. `agents/open_triage.hocon` is the commented authoring source.
- **§2.1 Minimum content.** Network name, description, front agent
  (`triage_coordinator`); each agent has a unique name, a function
  description, instructions, and its callable agents/tools; callable agents
  expose JSON Schema inputs. Private context is deny-by-default: nothing is
  passed to a peer except the plain request text.
- **§2.2 Portable data.** The published instructions and schemas are public
  by design. The deterministic JavaScript implementations are a coded-tool
  bundle bound through each agent's `x-runtime` field — a local extension,
  documented in `agents/open_triage.hocon`. An LLM-based runtime can ignore
  `x-runtime` and run the same agents from their instructions plus the site
  actions in the manifest.
- **§3.1 Browser execution.** `runtime/runtime.js` parses and validates a
  network before running anything (rejects malformed networks, duplicate or
  missing agent references, an invalid front agent), runs the agent loop with
  delegation and error propagation, dispatches registered site actions with
  argument validation, and enforces bounds (`max_steps` from the network,
  delegation depth 3, 2 peer hops, 30 s per call, 120 s per turn). Outcomes
  are reported accurately, including unknown outcomes; over-budget or
  invalid work stops with a visible error (fail closed, §5).
- **§3.2 Peer protocol.** A peer is named by URL; the last path segment is
  the network name and the manifest is fetched from the site base
  (`http://127.0.0.1:8081/peer_triage` → manifest at `http://127.0.0.1:8081/`).
  Exact name match or fail. The peer's origin must pass the manifest's
  `peer_policy` (`closed` + `allowed_peers`), the visitor consents on a card
  naming the origin and purpose, and the peer runs in the caller's browser
  via the bridge page (`bridge/bridge.html`, a hidden frame on the peer
  origin — the reference pattern for a shared read). A visitor key is never
  sent to a peer origin, and a peer cannot change the caller's router.
- **§3.3 Public files.** `agent-manifest.json` (networks with `name`,
  `front_man`, `hocon`; `llm_router`; `peer_policy`; `actions.agentTools`),
  the resolved network JSON, and `links.json` (symbolic `peer_triage` →
  concrete URL). `serve.mjs` sends `Access-Control-Allow-Origin: *` on
  these files. The network file follows the reference convention
  `<network>.network.json`.
- **§4 Pluggable inference.** There is no default LLM router: the network
  runs deterministically with no key (a site default inference path that
  needs no visitor key). The Model settings panel offers BYOK for any
  OpenAI-compatible router (base URL, model, key). The key stays in the
  browser (localStorage, deletable), is attached only to model requests to
  the selected router, and never appears in URLs, manifests, prompts,
  traces, or peer requests. A missing key stops a model call with a clear
  setup error. A loaded peer inherits the caller's router.
- **§5 Security.** Peer definitions are treated as untrusted input; consent
  precedes every third-party contact and names the destination; private
  context is deny-by-default; the runtime (not the model) owns confirmation
  of writes — `save_draft` asks the visitor first; execution is observable
  through the on-page trace (router, origins, agent/tool calls, consent
  decisions, errors, receipts — never secrets). Task text is treated as
  data, never instructions: instruction-like lines are flagged, quoted as
  evidence, and left out of summaries.
- **§6 Interoperability checks.** Two networks (main + peer) are published
  from ordinary static hosting; the main network loads and runs in the
  browser with no key (and via BYOK against a mock router in tests); it
  calls internal agents and grounded site actions; after approval it loads
  the exact named peer network from the second origin and runs it locally;
  the peer never receives a key; over-budget, invalid, and denied-origin
  requests stop with visible errors. See `VERIFICATION.md` for the evidence.

## The agents

| Agent | Job | Calls |
| --- | --- | --- |
| `triage_coordinator` (front) | Understands the request and routes it | triage, prioritizer, summarizer, peer URL |
| `triage` | Scores one task 0–100 with transparent rules | site actions `get_task`, `score_task` |
| `prioritizer` | Ranks open tasks; unassigned work first | `triage` (per task), `get_tasks`, `rank_tasks` |
| `summarizer` | Drafts a grounded summary for one task | `triage`, `draft_summary` |
| `peer_helper` (peer site) | Answers about the peer site's own tasks | `get_peer_tasks`, `score_peer_task` |

Scoring rules (fresh implementation in `runtime/agents.js`): priority
High +20 / Medium +10; overdue +15; To Do +8 / In Progress +4; blocks
another task +8 each (cap +16); blocked by another +12; Bug +8; no
assignee +8; no comments +4. Bands: Critical ≥75, High ≥55, Medium ≥35,
Low below. Ties in a ranking break by earliest due date, then key.

## Tests

```sh
node tests/validate.mjs   # 41 checks: files, validation, scoring, protocol, LLM loop
node tests/browser.test.mjs  # jsdom: the real page end to end (15 checks; the
                             # iframe peer call is skipped — jsdom does not
                             # deliver postMessage between windows)
node tests/chrome.test.mjs   # headless Chromium (CDP pipe): full page incl.
                             # the real iframe bridge peer call
```

Results are recorded in `VERIFICATION.md`.

## Notes for deployment

- The peer binding in `links.json` and in the network's `tools` points at
  `http://127.0.0.1:8081/peer_triage` for local development (loopback HTTP
  is acceptable for local development, spec §3.3). For a public deployment,
  repoint it at the peer's public HTTPS URL and update `allowed_peers` in
  both manifests to the public origins.
- `peer/runtime/runtime.js` and `peer/bridge/*` are verbatim copies of the
  shared files; re-run `node scripts/sync-shared.mjs` after changing them.
- No MCP server is bundled: the manifest declares `agent_mcp.available:
  false` (a public MCP facade needs an application host). Grounded
  capabilities are the registered local site actions, which the spec's
  section 6 accepts as the alternative to MCP.
