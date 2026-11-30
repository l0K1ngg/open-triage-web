/* Open Triage Web — page logic. Boots the runtime, renders the task board
 * and chat, and wires the model-settings and peer panels. No keys are ever
 * written to the page or the trace; the API key lives only in localStorage
 * and is attached solely to requests to the configured router.
 */
(function () {
  'use strict';

  var LS_KEY = 'open-triage-llm';

  var runtime = null;
  var network = null;
  var manifest = null;
  var links = null;
  var settings = loadSettings();

  var $ = function (id) { return document.getElementById(id); };

  /* ---------------- dialogs (consent + action confirmation) ------------ */
  function askUser(dialogEl, bodyEl, text) {
    return new Promise(function (resolve) {
      bodyEl.textContent = text;
      var done = false;
      function finish(value) {
        if (done) return;
        done = true;
        dialogEl.removeEventListener('click', onClick);
        try { dialogEl.close(); } catch (e) { dialogEl.removeAttribute('open'); }
        resolve(value);
      }
      function onClick(ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (!btn) return;
        ev.preventDefault();
        finish(btn.value === 'allow');
      }
      dialogEl.addEventListener('click', onClick);
      try {
        if (typeof dialogEl.showModal === 'function') dialogEl.showModal();
        else dialogEl.setAttribute('open', '');
      } catch (e) { dialogEl.setAttribute('open', ''); }
    });
  }

  /* ---------------- peer bridge frame ---------------------------------- */
  function createPeerFrame(base, networkName, request, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var origin;
      try { origin = new URL(base).origin; } catch (e) { reject(new Error('Invalid peer base URL: ' + base)); return; }
      var iframe = document.createElement('iframe');
      iframe.style.display = 'none';
      iframe.setAttribute('title', 'Peer agent bridge');
      iframe.src = base + 'bridge/bridge.html';
      var requestId = 'req-' + Math.random().toString(36).slice(2);
      var settled = false;
      var timer = setTimeout(function () { finish(new Error('Peer at ' + origin + ' did not answer in time.')); }, timeoutMs);
      function finish(err, result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
        if (err) reject(err); else resolve(result);
      }
      function onMessage(event) {
        var d = event.data || {};
        if (d.type === 'peer-ready' || d.type === 'peer-result') {
          onTrace({ kind: 'peer-msg', detail: { type: d.type, origin: event.origin, expected: origin, sourceMatches: event.source === iframe.contentWindow } });
        }
        if (event.origin !== origin) return;
        if (event.source !== iframe.contentWindow) return;
        if (d.type === 'peer-ready') {
          onTrace({ kind: 'peer-ready', detail: { origin: origin } });
          iframe.contentWindow.postMessage({ type: 'run-peer', requestId: requestId, network: networkName, request: request }, origin);
        } else if (d.type === 'peer-result' && d.requestId === requestId) {
          if (d.error) finish(new Error(d.error));
          else finish(null, { text: d.text, structured: d.structured || null });
        }
      }
      window.addEventListener('message', onMessage);
      iframe.addEventListener('error', function () { finish(new Error('Could not load the peer bridge at ' + origin + '.')); });
      // The bridge only answers 'peer-ready' to a 'ping', and it only listens
      // once its scripts have loaded — so ping on the iframe load event.
      // (Without this, caller and bridge wait for each other forever.)
      iframe.addEventListener('load', function () {
        onTrace({ kind: 'peer-frame-load', detail: { origin: origin, src: iframe.src } });
        try { iframe.contentWindow.postMessage({ type: 'ping' }, origin); onTrace({ kind: 'peer-ping-sent', detail: { origin: origin } }); } catch (e) { finish(new Error('Could not reach the peer bridge at ' + origin + '.')); }
      });
      document.body.appendChild(iframe);
    });
  }

  /* ---------------- settings ------------------------------------------- */
  function loadSettings() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return { mode: 'deterministic', baseUrl: '', model: '', key: '' };
      var s = JSON.parse(raw);
      return { mode: s.mode || 'deterministic', baseUrl: s.baseUrl || '', model: s.model || '', key: s.key || '' };
    } catch (e) { return { mode: 'deterministic', baseUrl: '', model: '', key: '' }; }
  }

  function currentLlm() {
    if (settings.mode !== 'byok') return null;
    return { baseUrl: settings.baseUrl, model: settings.model, apiKey: settings.key };
  }

  function renderSettings() {
    var radios = document.querySelectorAll('input[name="llm-mode"]');
    radios.forEach(function (r) { r.checked = (r.value === settings.mode); });
    $('byok-fields').hidden = settings.mode !== 'byok';
    $('llm-base').value = settings.baseUrl;
    $('llm-model').value = settings.model;
    $('llm-key').value = settings.key;
    if (settings.mode === 'byok') {
      $('llm-status').textContent = 'Active router: ' + (settings.baseUrl || '(none set)') + ' · model ' + (settings.model || '(none set)') + (settings.key ? ' · key saved' : ' · NO KEY — model calls will stop with a setup error.');
      $('mode-line').textContent = 'Mode: LLM (bring your own key).';
    } else {
      $('llm-status').textContent = 'Active router: deterministic (no key).';
      $('mode-line').textContent = 'Mode: deterministic — no key needed.';
    }
  }

  /* ---------------- task board ------------------------------------------ */
  function renderTasks() {
    var tbody = document.querySelector('#task-table tbody');
    tbody.innerHTML = '';
    window.OpenTriageAgents.listTasks().forEach(function (t) {
      var tr = document.createElement('tr');
      if (t.draft) tr.className = 'draft-saved';
      var statusClass = t.status === 'To Do' ? 'todo' : 'progress';
      var priClass = t.priority === 'High' ? 'high' : t.priority === 'Medium' ? 'medium' : 'low';
      tr.innerHTML =
        '<td><strong>' + t.key + '</strong></td>' +
        '<td>' + escapeHtml(t.title) + (t.draft ? ' <span class="pill">draft saved</span>' : '') + '</td>' +
        '<td>' + t.type + '</td>' +
        '<td><span class="pill ' + statusClass + '">' + t.status + '</span></td>' +
        '<td><span class="pill ' + priClass + '">' + t.priority + '</span></td>' +
        '<td>' + (t.assignee ? escapeHtml(t.assignee) : 'Unassigned') + '</td>' +
        '<td>' + (t.dueDate || '—') + '</td>';
      var td = document.createElement('td');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'secondary';
      btn.textContent = 'Triage';
      btn.addEventListener('click', function () { sendChat('Triage ' + t.key); });
      td.appendChild(btn);
      tr.appendChild(td);
      tbody.appendChild(tr);
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- chat ------------------------------------------------- */
  function addMessage(who, text, structured, isError) {
    var box = $('messages');
    var div = document.createElement('div');
    div.className = 'msg ' + (who === 'user' ? 'user' : isError ? 'error' : 'agent');
    var whoEl = document.createElement('span');
    whoEl.className = 'who';
    whoEl.textContent = who === 'user' ? 'You' : isError ? 'Error' : 'Triage network';
    div.appendChild(whoEl);
    var body = document.createElement('div');
    body.textContent = text;
    div.appendChild(body);
    if (structured) renderStructured(div, structured);
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
    return div;
  }

  function renderStructured(container, s) {
    if (s && typeof s.score === 'number' && s.factors) {
      var card = document.createElement('div');
      card.className = 'score-card';
      var head = document.createElement('div');
      var big = document.createElement('span');
      big.className = 'score-big';
      big.textContent = s.score + '/100';
      var band = document.createElement('span');
      band.className = 'band ' + s.band.toLowerCase();
      band.textContent = s.band;
      head.appendChild(big);
      head.appendChild(band);
      card.appendChild(head);
      var ul = document.createElement('ul');
      s.factors.forEach(function (f) {
        var li = document.createElement('li');
        li.textContent = f.label + ' (+' + f.points + ')';
        ul.appendChild(li);
      });
      card.appendChild(ul);
      if (s.flags && s.flags.length) {
        var flags = document.createElement('div');
        flags.className = 'flags';
        flags.textContent = 'Risk flags: ' + s.flags.join(', ');
        card.appendChild(flags);
      }
      container.appendChild(card);
    } else if (s && Array.isArray(s.ranking)) {
      var table = document.createElement('table');
      table.className = 'rank-table';
      var html = '<thead><tr><th>#</th><th>Task</th><th>Score</th><th>Band</th></tr></thead><tbody>';
      s.ranking.forEach(function (r, i) {
        html += '<tr><td>' + (i + 1) + '</td><td>' + escapeHtml(r.key + ' — ' + r.title) + '</td><td>' + r.score + '</td><td>' + r.band + '</td></tr>';
      });
      table.innerHTML = html + '</tbody>';
      container.appendChild(table);
    }
    if (s && typeof s.summary === 'string') {
      var draft = document.createElement('div');
      draft.className = 'score-card';
      var p = document.createElement('p');
      p.textContent = s.summary;
      draft.appendChild(p);
      var save = document.createElement('button');
      save.type = 'button';
      save.textContent = 'Save draft to ' + s.key;
      save.addEventListener('click', async function () {
        save.disabled = true;
        try {
          var res = await runtime.callSiteAction('save_draft', { ref: s.key, summary: s.summary });
          if (res && res.ok) {
            addMessage('agent', 'Draft saved to ' + s.key + '. (The visitor confirmed this write.)', null, false);
            renderTasks();
          } else {
            addMessage('agent', 'Not saved: ' + (res && res.reason ? res.reason : 'the visitor declined.'), null, true);
          }
        } catch (e) {
          addMessage('agent', 'Could not save the draft: ' + e.message, null, true);
        }
        save.disabled = false;
      });
      draft.appendChild(save);
      container.appendChild(draft);
    }
    if (s && s.injection && s.injection.found) {
      var warn = document.createElement('div');
      warn.className = 'warn';
      warn.textContent = '⚠ ' + s.injection.note + ' Evidence: "' + s.injection.evidence.join(' | ') + '"';
      container.appendChild(warn);
    }
  }

  async function sendChat(text) {
    text = (text || '').trim();
    if (!text || !runtime || !network) return;
    addMessage('user', text, null, false);
    $('send-btn').disabled = true;
    $('chat-input').value = '';
    try {
      var out = await runtime.run(network, text, currentLlm());
      addMessage('agent', out.text, out.structured || null, false);
    } catch (e) {
      addMessage('agent', e && e.message ? e.message : String(e), null, true);
    }
    $('send-btn').disabled = false;
    $('chat-input').focus();
  }

  /* ---------------- trace ----------------------------------------------- */
  function onTrace(entry) {
    var log = $('trace-log');
    if (!log) return;
    var li = document.createElement('li');
    var b = document.createElement('b');
    b.textContent = entry.kind;
    li.appendChild(b);
    li.appendChild(document.createTextNode(' ' + JSON.stringify(entry.detail)));
    log.appendChild(li);
    while (log.children.length > 200) log.removeChild(log.firstChild);
  }

  /* ---------------- boot ------------------------------------------------- */
  async function boot() {
    // The site may be served from a subpath (e.g. GitHub Pages project
    // pages), so resolve public files against this page's own directory,
    // never against the domain root.
    var siteBase = new URL('./', window.location.href).href;
    renderSettings();
    renderTasks();
    $('call-url').textContent = siteBase + 'open_triage';
    try {
      manifest = await fetch('agent-manifest.json').then(function (r) {
        if (!r.ok) throw new Error('agent-manifest.json: HTTP ' + r.status);
        return r.json();
      });
      links = await fetch('links.json').then(function (r) {
        if (!r.ok) throw new Error('links.json: HTTP ' + r.status);
        return r.json();
      });
      runtime = window.OpenTriageRuntime.createRuntime({
        agents: window.OpenTriageAgents,
        links: links,
        manifest: manifest,
        siteBase: siteBase,
        onTrace: onTrace,
        requestConsent: function (info) {
          var text = 'The triage network wants to contact ' + info.origin + ' to run the "' + info.network + '" network.\n\nPurpose: ' + info.purpose + '\nRequest: "' + info.preview + '"\n\nYour key, if any, is never sent to the peer. The peer runs in this browser with your router and limits.';
          return askUser($('consent-dialog'), $('consent-body'), text);
        },
        requestActionConfirm: function (info) {
          var text = 'The network wants to run the "' + info.action + '" action (' + info.effect + ') with these arguments:\n' + JSON.stringify(info.args, null, 2) + '\n\nNothing is written until you confirm.';
          return askUser($('confirm-dialog'), $('confirm-body'), text);
        },
        createPeerFrame: createPeerFrame
      });
      network = await runtime.loadNetwork(manifest, 'open_triage', siteBase);
      $('boot-status').textContent = 'Network "open_triage" loaded: ' + network.definition.tools.map(function (a) { return a.name; }).join(', ') + '. Front agent: ' + network.entry.front_man + '.';
      var chips = $('chips');
      (manifest.networks[0].sample_queries || []).forEach(function (q) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = q;
        btn.addEventListener('click', function () { sendChat(q); });
        chips.appendChild(btn);
      });
      addMessage('agent', 'Hi — I am the Open Triage network. I score tasks, rank your work, and draft summaries, all in this browser with no key. Try "Triage TASK-1" or "What should I work on next?".', null, false);
    } catch (e) {
      $('boot-status').textContent = 'Could not load the agent network: ' + (e && e.message ? e.message : String(e));
      addMessage('agent', 'The agent network failed to load: ' + (e && e.message ? e.message : String(e)), null, true);
    }
  }

  /* ---------------- wiring ---------------------------------------------- */
  document.addEventListener('DOMContentLoaded', function () {
    $('chat-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      sendChat($('chat-input').value);
    });
    document.querySelectorAll('input[name="llm-mode"]').forEach(function (r) {
      r.addEventListener('change', function () {
        settings.mode = r.value;
        renderSettings();
      });
    });
    $('llm-save').addEventListener('click', function () {
      settings = {
        mode: document.querySelector('input[name="llm-mode"]:checked').value,
        baseUrl: $('llm-base').value.trim(),
        model: $('llm-model').value.trim(),
        key: $('llm-key').value
      };
      try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch (e) { /* storage unavailable */ }
      renderSettings();
    });
    $('llm-delete').addEventListener('click', function () {
      settings = { mode: 'deterministic', baseUrl: '', model: '', key: '' };
      try { localStorage.removeItem(LS_KEY); } catch (e) { /* ignore */ }
      renderSettings();
    });
    $('trace-clear').addEventListener('click', function () { $('trace-log').innerHTML = ''; });
    $('peer-ask').addEventListener('click', function () { sendChat('Ask the peer helper what it can do'); });
    $('peer-call').addEventListener('click', async function () {
      var url = $('peer-url').value.trim();
      var req = $('peer-request').value.trim();
      if (!url || !req) { $('peer-status').textContent = 'Enter a peer network URL and a request.'; return; }
      $('peer-status').textContent = 'Contacting ' + url + '…';
      try {
        var out = await runtime.callPeerNetwork(url, req);
        $('peer-status').textContent = '';
        addMessage('agent', out.text, out.structured || null, false);
      } catch (e) {
        $('peer-status').textContent = '';
        addMessage('agent', 'Peer call failed: ' + (e && e.message ? e.message : String(e)), null, true);
      }
    });
    $('call-copy').addEventListener('click', function () {
      var text = $('call-url').textContent;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(function () { /* ignore */ });
      }
      $('call-copy').textContent = 'Copied';
      setTimeout(function () { $('call-copy').textContent = 'Copy'; }, 1500);
    });
    boot();
  });
})();
