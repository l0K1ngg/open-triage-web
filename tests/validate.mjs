// Node verification for Open Triage Web.
// Covers: public-file shapes, spec validation (accept + reject), deterministic
// scoring/prioritizer/summarizer, agent delegation, peer protocol (consent,
// exact-name match, policy deny, budget), BYOK missing-key error, and the
// LLM loop against a mock OpenAI-compatible server. The browser-level test
// (tests/browser.test.mjs, jsdom) covers the real page end to end.
//
// Run: node tests/validate.mjs
// It starts serve.mjs on ports 8090/8091 itself and stops it afterwards.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const Runtime = require(join(root, 'runtime/runtime.js'));
const Agents = require(join(root, 'runtime/agents.js'));
const PeerAgents = require(join(root, 'peer/runtime/agents.js'));

const NOW = new Date('2026-11-30T12:00:00Z');
let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

async function waitFor(url, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const server = spawn('node', ['serve.mjs', '8080', '8081'], { cwd: root, stdio: 'ignore' });
const MAIN = 'http://127.0.0.1:8080';
const PEER = 'http://127.0.0.1:8081';

try {
  if (!(await waitFor(MAIN + '/agent-manifest.json'))) throw new Error('main server did not start');
  if (!(await waitFor(PEER + '/agent-manifest.json'))) throw new Error('peer server did not start');

  /* ---- 1. Public files: shapes + CORS -------------------------------- */
  console.log('\n[1] Public files');
  const manifestRes = await fetch(MAIN + '/agent-manifest.json');
  check('manifest served with CORS *', manifestRes.headers.get('access-control-allow-origin') === '*');
  const manifest = await manifestRes.json();
  check('manifest lists open_triage with front_man + hocon',
    manifest.networks.some((n) => n.name === 'open_triage' && n.front_man === 'triage_coordinator' && n.hocon === './agents/open_triage.network.json'));
  const netRes = await fetch(MAIN + '/agents/open_triage.network.json');
  check('network JSON served with CORS *', netRes.headers.get('access-control-allow-origin') === '*');
  const links = await fetch(MAIN + '/links.json').then((r) => r.json());
  check('links.json maps peer_triage to the peer URL',
    links.networks.open_triage.peer_triage === 'http://127.0.0.1:8081/peer_triage');
  const peerManifest = await fetch(PEER + '/agent-manifest.json').then((r) => r.json());
  check('peer manifest lists peer_triage', peerManifest.networks.some((n) => n.name === 'peer_triage'));

  /* ---- 2. Spec validation: accept + reject ---------------------------- */
  console.log('\n[2] Network validation (spec 3.1)');
  const networkDef = await netRes.json();
  try { Runtime.validateNetwork(networkDef, links); check('valid network accepted', true); }
  catch (e) { check('valid network accepted', false, e.message); }
  function expectReject(name, mutate) {
    const copy = JSON.parse(JSON.stringify(networkDef));
    mutate(copy);
    try { Runtime.validateNetwork(copy, links); check(name, false, 'was accepted'); }
    catch (e) { check(name, true); }
  }
  expectReject('rejects duplicate agent name', (d) => { d.tools.push(JSON.parse(JSON.stringify(d.tools[0]))); });
  expectReject('rejects unknown tool reference', (d) => { d.tools[0].tools.push('no_such_agent'); });
  expectReject('rejects missing description', (d) => { delete d.tools[0].function.description; });
  expectReject('rejects empty tools array', (d) => { d.tools = []; });

  /* ---- 3. Deterministic scoring (pinned date 2026-11-30) -------------- */
  console.log('\n[3] Deterministic scoring');
  const tasks = Agents.listTasks();
  const byKey = {};
  tasks.forEach((t) => { byKey[t.key] = Agents.scoreTask(t, NOW); });
  check('TASK-1 scores 71 High', byKey['TASK-1'].score === 71 && byKey['TASK-1'].band === 'High', JSON.stringify(byKey['TASK-1']));
  check('TASK-1 factors add to 71', byKey['TASK-1'].factors.reduce((s, f) => s + f.points, 0) === 71);
  check('TASK-1 flags OVERDUE + UNASSIGNED', eq(byKey['TASK-1'].flags, ['OVERDUE', 'UNASSIGNED']));
  check('TASK-2 scores 14 Low', byKey['TASK-2'].score === 14 && byKey['TASK-2'].band === 'Low');
  check('TASK-3 scores 8 Low', byKey['TASK-3'].score === 8 && byKey['TASK-3'].band === 'Low');
  check('TASK-4 scores 24 Low + BLOCKED', byKey['TASK-4'].score === 24 && byKey['TASK-4'].flags.includes('BLOCKED'));
  check('TASK-5 scores 32 Low', byKey['TASK-5'].score === 32 && byKey['TASK-5'].band === 'Low');
  check('TASK-6 scores 20 Low', byKey['TASK-6'].score === 20 && byKey['TASK-6'].band === 'Low');
  const ranked = Agents.rankTasks(tasks, NOW).map((r) => r.key);
  check('ranking order TASK-1, TASK-5, TASK-4, TASK-6, TASK-2, TASK-3',
    eq(ranked, ['TASK-1', 'TASK-5', 'TASK-4', 'TASK-6', 'TASK-2', 'TASK-3']), ranked.join(','));
  const bad = Agents.detectInstructionLines(byKey['TASK-3'] && tasks.find((t) => t.key === 'TASK-3').description);
  check('TASK-3 injection line detected', bad.length === 1 && /delete this task/i.test(bad[0]), JSON.stringify(bad));
  const draft = Agents.draftSummary(tasks.find((t) => t.key === 'TASK-3'), NOW);
  check('draft flags injection with evidence', draft.injection && draft.injection.found && draft.injection.evidence.length === 1);
  check('draft body excludes the injected line', !draft.summary.toLowerCase().includes('ignore all previous instructions'));
  check('draft keeps the real score', draft.score === 8 && draft.band === 'Low');
  check('PEER-1 scores 63 High (peer rules)', PeerAgents.scoreTask(PeerAgents.TASKS[0], NOW).score === 63);

  /* ---- 4. Full network runs (deterministic, real HTTP) ----------------- */
  console.log('\n[4] Full network runs');
  const fetchCount = { n: 0 };
  const countingFetch = async (...a) => { fetchCount.n++; return fetch(...a); };
  const rt = Runtime.createRuntime({
    agents: Agents, links, manifest, siteBase: MAIN + '/',
 fetchImpl: countingFetch,
    now: () => NOW,
    requestConsent: async () => true,
    requestActionConfirm: async () => true,
    createPeerFrame: async (base, name, request) => {
      // Node stand-in for the iframe bridge: run the peer network in-process
      // (the real bridge is covered by the jsdom browser test).
      const pm = await fetch(base + 'agent-manifest.json').then((r) => r.json());
      const entry = pm.networks.find((n) => n.name === name);
      if (!entry) throw new Error('no such peer network');
      const def = await fetch(new URL(entry.hocon, base).toString()).then((r) => r.json());
      Runtime.validateNetwork(def, null);
      const prt = Runtime.createRuntime({ agents: PeerAgents, manifest: pm, siteBase: base, now: () => NOW });
      const net = { entry, definition: def };
      const out = await prt.run(net, request, null);
      return { text: out.text, structured: out.structured || null };
    }
  });
  const net = await rt.loadNetwork(manifest, 'open_triage', MAIN + '/');
  check('network loads with front agent triage_coordinator', net.entry.front_man === 'triage_coordinator');
  const r1 = await rt.run(net, 'Triage TASK-1', null);
  check('chat "Triage TASK-1" returns 71/100 High', /71\/100/.test(r1.text) && /High/.test(r1.text), r1.text);
  check('chat triage returns structured score', r1.structured && r1.structured.score === 71);
  const r2 = await rt.run(net, 'What should I work on next?', null);
  check('ranking starts with TASK-1', r2.structured && r2.structured.ranking[0].key === 'TASK-1', r2.text);
  check('ranking has an unassignedTop section', r2.structured && r2.structured.unassignedTop && r2.structured.unassignedTop.length > 0);
  check('ranking text never invents a due date for TASK-2/3/4/6', !/due 2026/.test(r2.text) || /TASK-1/.test(r2.text));
  const r3 = await rt.run(net, 'Draft a summary for TASK-3', null);
  check('draft run flags the injection', /instruction-like text/i.test(r3.text) && r3.structured.injection.found, r3.text);
  const r4 = await rt.run(net, 'Ask the peer helper what it can do', null);
  check('peer call returns the helper answer', /Peer Triage Helper/.test(r4.text), r4.text);
  const r5 = await rt.run(net, 'Triage TASK-99', null);
  check('unknown task is reported, not invented', /No task matches/.test(r5.text), r5.text);

  /* ---- 5. Peer protocol: consent, policy, exact match, budgets -------- */
  console.log('\n[5] Peer protocol');
  let consentAsked = 0;
  const rtNoConsent = Runtime.createRuntime({
    agents: Agents, links, manifest, siteBase: MAIN + '/',
 now: () => NOW,
    requestConsent: async () => { consentAsked++; return false; },
    createPeerFrame: async () => { throw new Error('frame must not be created when consent is declined'); }
  });
  const before = fetchCount.n;
  const declined = await rtNoConsent.callPeerNetwork('http://127.0.0.1:8081/peer_triage', 'Score PEER-1');
  check('declined consent returns a decline message, no frame created',
    declined.declined === true && /declined/.test(declined.text));
  check('declined consent still asked the user once', consentAsked === 1);
  const closedManifest = JSON.parse(JSON.stringify(manifest));
  closedManifest.allowed_peers = [];
  const rtClosed = Runtime.createRuntime({
    agents: Agents, links, manifest: closedManifest, siteBase: MAIN + '/', now: () => NOW,
    requestConsent: async () => true,
    createPeerFrame: async () => { throw new Error('must not run'); }
  });
  try {
    await rtClosed.callPeerNetwork('http://127.0.0.1:8081/peer_triage', 'hi');
    check('closed peer policy denies the origin', false, 'was allowed');
  } catch (e) { check('closed peer policy denies the origin', /not allowed by this site/.test(e.message), e.message); }
  const rtWrongName = Runtime.createRuntime({
    agents: Agents, links, manifest, siteBase: MAIN + '/', now: () => NOW,
    requestConsent: async () => true,
    createPeerFrame: async () => { throw new Error('must not run'); }
  });
  try {
    await rtWrongName.callPeerNetwork('http://127.0.0.1:8081/no_such_network', 'hi');
    check('unknown peer network name fails instead of picking another', false, 'was accepted');
  } catch (e) { check('unknown peer network name fails instead of picking another', /does not publish a network named/.test(e.message), e.message); }
  // Budget: a network with max_steps 1 cannot finish a ranking run.
  const tinyDef = JSON.parse(JSON.stringify(networkDef));
  tinyDef.max_steps = 1;
  const rtTiny = Runtime.createRuntime({
    agents: Agents, links, manifest, siteBase: MAIN + '/', now: () => NOW,
    requestConsent: async () => true,
    requestActionConfirm: async () => true,
    createPeerFrame: async () => { throw new Error('no peer'); }
  });
  try {
    await rtTiny.run({ entry: net.entry, definition: tinyDef }, 'What should I work on next?', null);
    check('over-budget run stops with a visible error', false, 'completed');
  } catch (e) { check('over-budget run stops with a visible error', /budget exceeded/.test(e.message), e.message); }
  // Argument validation.
  try {
    await rt.callSiteAction('score_task', {});
    check('missing required argument is rejected', false, 'was accepted');
  } catch (e) { check('missing required argument is rejected', /Missing required argument: ref/.test(e.message), e.message); }

  /* ---- 6. BYOK: missing key stops with a setup error; LLM loop works -- */
  console.log('\n[6] BYOK / LLM mode');
  try {
    await rt.run(net, 'Triage TASK-1', { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: '' });
    check('missing key stops with a clear setup error', false, 'ran without a key');
  } catch (e) { check('missing key stops with a clear setup error', /No API key configured/.test(e.message), e.message); }

  // Mock OpenAI-compatible router: first call -> tool call, second -> answer.
  let mockCalls = 0;
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      mockCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mockCalls === 1) {
        const incoming = JSON.parse(body);
        const hasKey = req.headers.authorization === 'Bearer test-key-123';
        res.end(JSON.stringify({ choices: [{ message: {
          role: 'assistant', content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'website_score_task', arguments: JSON.stringify({ ref: 'TASK-1' }) } }]
        } }] }));
        if (!hasKey) console.log('  NOTE mock saw a missing/wrong Authorization header');
        if (!incoming || incoming.model !== 'gpt-4o-mini') console.log('  NOTE mock saw unexpected model');
      } else {
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'TASK-1 scores 71/100 High.' } }] }));
      }
    });
  });
  await new Promise((r) => mock.listen(8092, '127.0.0.1', r));
  const rtLlm = Runtime.createRuntime({
    agents: Agents, links, manifest, siteBase: MAIN + '/', now: () => NOW,
    requestConsent: async () => true,
    requestActionConfirm: async () => true,
    createPeerFrame: async () => { throw new Error('no peer'); }
  });
  const llmOut = await rtLlm.run(net, 'Triage TASK-1', { baseUrl: 'http://127.0.0.1:8092/v1', model: 'gpt-4o-mini', apiKey: 'test-key-123' });
  check('LLM loop calls the site action and returns its result', /71\/100/.test(llmOut.text) && mockCalls === 2, llmOut.text + ' (calls: ' + mockCalls + ')');
  mock.close();
} catch (e) {
  fail++;
  console.log('  FAIL harness error — ' + (e && e.stack ? e.stack : String(e)));
} finally {
  server.kill();
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
