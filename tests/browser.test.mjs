// Browser-level test for Open Triage Web (jsdom).
// Loads the real index.html with its real scripts, drives the chat with
// scripted interactions, and asserts on the rendered DOM. Also exercises
// the real iframe bridge peer call (main page on 8080 -> peer on 8081).
//
// Run: node tests/browser.test.mjs
// (jsdom lives in /tmp/oaw-jsdom, not in the project, to keep the site
// dependency-free. It starts serve.mjs on ports 8080/8081 itself.)
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const { JSDOM, VirtualConsole } = require('/tmp/oaw-jsdom/node_modules/jsdom/lib/api.js');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

async function waitFor(fn, timeoutMs = 15000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const v = fn(); if (v) return v; } catch (e) { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for: ' + label);
}

const server = spawn('node', ['serve.mjs', '8080', '8081'], { cwd: root, stdio: 'ignore' });

// Wait for both servers before the page tries to fetch its scripts.
async function waitForServer(url, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

try {
  if (!(await waitForServer('http://127.0.0.1:8080/agent-manifest.json'))) throw new Error('main server did not start');
  if (!(await waitForServer('http://127.0.0.1:8081/agent-manifest.json'))) throw new Error('peer server did not start');
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push('jsdomError: ' + (e && e.message ? e.message : String(e))));
  virtualConsole.on('error', (...a) => errors.push('console.error: ' + a.join(' ')));

  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:8080/',
    resources: 'usable',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      // Bridge Node fetch into jsdom: resolve relative URLs against the
      // document URL (as a real browser does), and drop the jsdom
      // AbortSignal, which Node fetch rejects as a foreign realm object.
      window.fetch = (url, opts) => {
        const copy = Object.assign({}, opts || {});
        delete copy.signal;
        return fetch(new URL(url, window.location.href).toString(), copy);
      };
    }
  });
  const { document } = dom.window;

  const agentMessages = () => Array.from(document.querySelectorAll('#messages .msg.agent'));
  const lastAgent = () => agentMessages()[agentMessages().length - 1];

  async function sendChat(text) {
    const before = agentMessages().length;
    document.getElementById('chat-input').value = text;
    document.getElementById('chat-form').dispatchEvent(
      new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => agentMessages().length > before, 15000, 'agent reply to "' + text + '"');
    return lastAgent();
  }

  // Boot
  await waitFor(() => document.getElementById('boot-status').textContent.includes('loaded'), 15000, 'network boot');
  check('page boots and loads the network', true);
  check('task board renders 6 tasks', document.querySelectorAll('#task-table tbody tr').length === 6);
  check('sample query chips rendered', document.querySelectorAll('#chips button').length >= 4);
  check('mode line shows deterministic (no key)', document.getElementById('mode-line').textContent.includes('deterministic'));

  // 1. Triage TASK-1
  let msg = await sendChat('Triage TASK-1');
  check('chat shows 71/100 for TASK-1', msg.textContent.includes('71/100'));
  check('score card rendered with band High', !!msg.querySelector('.score-big') && msg.querySelector('.score-big').textContent === '71/100' && msg.textContent.includes('High'));
  check('score card lists factors', msg.querySelectorAll('.score-card li').length === 7);

  // 2. Ranking
  msg = await sendChat('What should I work on next?');
  const firstRow = msg.querySelector('.rank-table tbody tr');
  check('ranking table rendered, TASK-1 first', !!firstRow && firstRow.textContent.includes('TASK-1'));
  check('ranking table has 6 rows', msg.querySelectorAll('.rank-table tbody tr').length === 6);

  // 3. Draft + injection + save (with confirmation dialog)
  msg = await sendChat('Draft a summary for TASK-3');
  check('draft flags the injection with evidence', /instruction-like text/i.test(msg.textContent) && /delete this task/i.test(msg.textContent));
  const saveBtn = Array.from(msg.querySelectorAll('button')).find((b) => b.textContent.includes('Save draft'));
  check('draft offers a Save button', !!saveBtn);
  if (saveBtn) {
    saveBtn.click();
    await waitFor(() => document.getElementById('confirm-dialog').hasAttribute('open'), 5000, 'confirm dialog');
    check('write action asks for confirmation first', true);
    document.getElementById('confirm-allow').click();
    await waitFor(() => document.querySelector('#task-table tbody tr.draft-saved'), 8000, 'draft-saved row');
    check('draft saved onto the task after confirmation', true);
  }

  // 4. Peer call: consent is asked first. jsdom does not deliver
  // postMessage between parent and iframe windows, so the allow path is
  // covered by tests/chrome.test.mjs (real Chromium) instead; here we
  // verify the decline path end to end in the page.
  const peerPromise = sendChat('Ask the peer helper what it can do');
  await waitFor(() => document.getElementById('consent-dialog').hasAttribute('open'), 8000, 'consent dialog');
  check('peer contact asks for consent first', true);
  check('consent dialog names the peer origin', document.getElementById('consent-body').textContent.includes('127.0.0.1:8081'));
  document.getElementById('consent-deny').click();
  msg = await peerPromise;
  check('declined peer contact returns a decline message', /declined/.test(msg.textContent), msg.textContent.slice(0, 200));

  // 5. Unknown task is reported, not invented
  msg = await sendChat('Triage TASK-99');
  check('unknown task reported as missing', /No task matches/.test(msg.textContent));

  // 6. No console errors through the whole session
  check('no console/jsdom errors during the session', errors.length === 0, errors.slice(0, 3).join(' | '));

  dom.window.close();
} catch (e) {
  fail++;
  console.log('  FAIL harness error — ' + (e && e.stack ? e.stack : String(e)));
} finally {
  server.kill();
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail === 0 ? 0 : 1);
