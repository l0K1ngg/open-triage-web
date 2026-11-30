// Real-browser test for Open Triage Web (headless Chromium via CDP pipe).
// Drives the actual page in /opt/meta-chromium/chrome through the Hatch
// sandbox (which requires --remote-debugging-pipe): boots, chats, saves a
// draft through the confirmation dialog, and calls the peer network
// through the real iframe bridge with consent.
//
// Run: node tests/chrome.test.mjs
// It starts serve.mjs on ports 8080/8081 itself, and a throwaway Chrome
// profile under /tmp/oaw-chrome-profile-test.
import { spawn, execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX = '/opt/hatch/bin/hatch-chromium-sandbox';

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

async function waitFor(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch (e) { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

const server = spawn('node', ['serve.mjs', '8080', '8081'], { cwd: root, stdio: 'ignore' });
try { execSync('rm -rf /tmp/oaw-chrome-profile-test'); } catch (e) { /* ignore */ }
// The sandbox requires the profile dir to exist before launch.
mkdirSync('/tmp/oaw-chrome-profile-test', { recursive: true });
// Watchdog: never hang silently — fail loudly instead.
const watchdog = setTimeout(() => {
  console.log('  FAIL watchdog: test did not finish in 150s (Chrome or CDP is stuck)');
  try { chrome.kill(); } catch (e) { /* ignore */ }
  server.kill();
  process.exit(1);
}, 150000);
const chrome = spawn(SANDBOX, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
  '--remote-debugging-pipe',
  '--user-data-dir=/tmp/oaw-chrome-profile-test', 'about:blank'
], {
  stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  env: Object.assign({}, process.env, { PATH: '/opt/meta-chromium:' + process.env.PATH })
});

try {
  if (!(await waitFor('http://127.0.0.1:8080/agent-manifest.json'))) throw new Error('site server did not start');

  // CDP over the pipe: messages are JSON + NUL.
  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  let buf = Buffer.alloc(0);
  chrome.stdio[4].on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let idx;
    while ((idx = buf.indexOf(0)) !== -1) {
      const raw = buf.subarray(0, idx).toString('utf8');
      buf = buf.subarray(idx + 1);
      if (!raw.trim()) continue;
      let msg;
      try { msg = JSON.parse(raw); } catch (e) { consoleErrors.push('bad CDP frame: ' + raw.slice(0, 200)); continue; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        consoleErrors.push('exception: ' + JSON.stringify(msg.params.exceptionDetails).slice(0, 300));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push('console.error: ' + msg.params.args.map((a) => a.value || a.description || '').join(' ').slice(0, 300));
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        consoleErrors.push('log.error: ' + (msg.params.entry.text || '') + ' ' + (msg.params.entry.url || ''));
      }
    }
  });
  function sendRaw(obj) {
    chrome.stdio[3].write(JSON.stringify(obj) + '\0');
  }
  function send(method, params, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('CDP call timed out after 30s: ' + method));
        }
      }, 30000);
      pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      const msg = { id, method, params: params || {} };
      if (sessionId) msg.sessionId = sessionId;
      sendRaw(msg);
    });
  }

  const created = await send('Target.createTarget', { url: 'http://127.0.0.1:8080/' });
  const session = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
  const sessionId = session.sessionId;
  const ssend = (method, params) => send(method, params, sessionId);
  async function evaluate(expression) {
    const r = await ssend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
    return r.result.value;
  }

  await ssend('Runtime.enable');
  await ssend('Page.enable');
  await ssend('Log.enable');
  await new Promise((r) => setTimeout(r, 2000)); // let the page boot

  const results = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, timeout) => {
      const t0 = Date.now();
      while (Date.now() - t0 < (timeout || 15000)) {
        try { const v = fn(); if (v) return v; } catch (e) {}
        await sleep(150);
      }
      throw new Error('timeout waiting');
    };
    const out = {};
    await waitFor(() => document.getElementById('boot-status').textContent.includes('loaded'));
    out.boot = true;
    out.tasks = document.querySelectorAll('#task-table tbody tr').length;
    out.chips = document.querySelectorAll('#chips button').length;
    out.modeDeterministic = document.getElementById('mode-line').textContent.includes('deterministic');
    const agentMsgs = () => Array.from(document.querySelectorAll('#messages .msg.agent'));
    async function sendChat(text) {
      const before = agentMsgs().length;
      document.getElementById('chat-input').value = text;
      document.getElementById('chat-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => agentMsgs().length > before);
      const msgs = agentMsgs();
      return msgs[msgs.length - 1];
    }
    let m = await sendChat('Triage TASK-1');
    out.triage71 = m.textContent.includes('71/100');
    out.scoreCard = !!m.querySelector('.score-big') && m.querySelector('.score-big').textContent === '71/100';
    out.factors = m.querySelectorAll('.score-card li').length;
    m = await sendChat('What should I work on next?');
    const firstRow = m.querySelector('.rank-table tbody tr');
    out.rankFirst = !!firstRow && firstRow.textContent.includes('TASK-1');
    out.rankRows = m.querySelectorAll('.rank-table tbody tr').length;
    m = await sendChat('Draft a summary for TASK-3');
    out.draftInjection = /instruction-like text/i.test(m.textContent) && /delete this task/i.test(m.textContent);
    const saveBtn = Array.from(m.querySelectorAll('button')).find((b) => b.textContent.includes('Save draft'));
    out.saveOffered = !!saveBtn;
    saveBtn.click();
    await waitFor(() => document.getElementById('confirm-dialog').hasAttribute('open'));
    out.confirmShown = true;
    document.getElementById('confirm-allow').click();
    await waitFor(() => document.querySelector('#task-table tbody tr.draft-saved'));
    out.draftSaved = true;
    const peerP = sendChat('Ask the peer helper what it can do');
    await waitFor(() => document.getElementById('consent-dialog').hasAttribute('open'));
    out.consentShown = true;
    out.consentNamesOrigin = document.getElementById('consent-body').textContent.includes('127.0.0.1:8081');
    document.getElementById('consent-allow').click();
    m = await peerP;
    out.peerAnswer = /Peer Triage Helper/.test(m.textContent);
    out.peerText = m.textContent.slice(0, 200);
    m = await sendChat('Triage TASK-99');
    out.unknownReported = /No task matches/.test(m.textContent);
    return out;
  })()`);

  check('page boots and loads the network', results.boot === true);
  check('task board renders 6 tasks', results.tasks === 6, 'got ' + results.tasks);
  check('sample query chips rendered', results.chips >= 4, 'got ' + results.chips);
  check('mode line shows deterministic (no key)', results.modeDeterministic === true);
  check('chat shows 71/100 for TASK-1', results.triage71 === true);
  check('score card rendered with band + 7 factors', results.scoreCard === true && results.factors === 7, 'factors=' + results.factors);
  check('ranking table rendered, TASK-1 first, 6 rows', results.rankFirst === true && results.rankRows === 6);
  check('draft flags the injection with evidence', results.draftInjection === true);
  check('draft offers Save; write asks for confirmation first', results.saveOffered === true && results.confirmShown === true);
  check('draft saved onto the task after confirmation', results.draftSaved === true);
  check('peer contact asks for consent naming the origin', results.consentShown === true && results.consentNamesOrigin === true);
  check('peer helper answers through the real bridge', results.peerAnswer === true, results.peerText);
  check('unknown task reported as missing', results.unknownReported === true);
  check('no console errors / page exceptions during the session', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
} catch (e) {
  fail++;
  console.log('  FAIL harness error — ' + (e && e.stack ? e.stack : String(e)));
} finally {
  clearTimeout(watchdog);
  try { chrome.kill(); } catch (e) { /* ignore */ }
  server.kill();
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
