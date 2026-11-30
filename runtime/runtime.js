/* Open Triage Web — browser runtime for the Worldwide Agentic Web MVP 0.3.
 *
 * Implements the minimum runtime behavior of spec section 3.1, the peer
 * protocol of section 3.2, the public files of section 3.3, pluggable
 * inference of section 4, and the security rules of section 5:
 *
 *  - Parse and validate a network before running anything: reject malformed
 *    networks, duplicate or missing agent references, an invalid front
 *    agent, and unsupported executable definitions.
 *  - Run the agent loop: agent-to-agent delegation, tool calls, error
 *    propagation, bounded history. Two inference modes:
 *      * deterministic (default, no key): agents run their deterministic
 *        JavaScript implementations bound via each agent's "x-runtime"
 *        field. No model call is made.
 *      * LLM (BYOK): an OpenAI-compatible chat-completions loop. The model
 *        only ever calls the registered site actions and the agent
 *        delegation tools. The key is sent only to the configured router.
 *  - Grounded capabilities: registered local site actions (name, purpose,
 *    JSON Schema, effect, handler). Arguments are validated; a write or
 *    irreversible action needs the visitor's confirmation first.
 *  - Peer networks: resolved by URL per section 3.2 (last path segment is
 *    the network name; the manifest comes from the site base). Exact name
 *    match or fail. Origin must pass the peer policy, the visitor must
 *    consent, and the peer runs in the caller's browser with the caller's
 *    router and limits. A visitor key is never sent to a peer origin.
 *  - Bounds: max_steps from the network, max delegation depth, max peer
 *    hops, per-call and per-turn timeouts. Over-budget work stops with a
 *    visible error (fail closed, spec section 5).
 *  - Observable execution: every step is traced (router, origins, agent
 *    and tool calls, consent decisions, errors, action receipts) without
 *    ever exposing a credential.
 *
 * UMD wrapper: browser classic script (window.OpenTriageRuntime) and Node
 * (module.exports) for tests. No dependencies beyond fetch.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OpenTriageRuntime = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_DEPTH = 3;          // agent delegation depth
  var MAX_PEER_HOPS = 2;      // peer networks per turn
  var FETCH_TIMEOUT_MS = 30000;
  var TURN_TIMEOUT_MS = 120000;

  function isHttpUrl(s) {
    return typeof s === 'string' && /^https?:\/\//i.test(s);
  }

  function joinUrl(base, rel) {
    try { return new URL(rel, base).toString(); } catch (e) { return null; }
  }

  function splitPeerUrl(peerUrl) {
    var u;
    try { u = new URL(peerUrl); } catch (e) { return null; }
    var parts = u.pathname.split('/').filter(function (p) { return p.length > 0; });
    if (parts.length === 0) return null;
    var name = parts[parts.length - 1];
    var basePath = '/' + parts.slice(0, parts.length - 1).join('/');
    if (basePath !== '/') basePath += '/';
    return { name: name, base: u.origin + basePath };
  }

  /* Minimal JSON Schema validation for tool arguments: required fields and
   * primitive types. Unknown properties are allowed. */
  function validateArgs(schema, args) {
    if (!schema || typeof schema !== 'object') return { ok: true };
    if (args === undefined || args === null) args = {};
    if (typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, reason: 'Arguments must be a JSON object.' };
    }
    var required = schema.required || [];
    for (var i = 0; i < required.length; i++) {
      if (args[required[i]] === undefined) {
        return { ok: false, reason: 'Missing required argument: ' + required[i] + '.' };
      }
    }
    var props = schema.properties || {};
    var keys = Object.keys(props);
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j];
      if (args[k] === undefined) continue;
      var want = props[k].type;
      var got = typeof args[k];
      if (want === 'integer') {
        if (got !== 'number' || Math.floor(args[k]) !== args[k]) {
          return { ok: false, reason: 'Argument "' + k + '" must be an integer.' };
        }
      } else if (want === 'number') {
        if (got !== 'number') return { ok: false, reason: 'Argument "' + k + '" must be a number.' };
      } else if (want === 'string') {
        if (got !== 'string') return { ok: false, reason: 'Argument "' + k + '" must be a string.' };
      } else if (want === 'boolean') {
        if (got !== 'boolean') return { ok: false, reason: 'Argument "' + k + '" must be a boolean.' };
      } else if (want === 'array') {
        if (!Array.isArray(args[k])) return { ok: false, reason: 'Argument "' + k + '" must be an array.' };
      } else if (want === 'object') {
        if (got !== 'object' || Array.isArray(args[k])) {
          return { ok: false, reason: 'Argument "' + k + '" must be an object.' };
        }
      }
    }
    return { ok: true };
  }

  function validateNetwork(def, links) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      throw new Error('Invalid network: the definition must be a JSON object.');
    }
    if (!def.metadata || typeof def.metadata.description !== 'string' || !def.metadata.description) {
      throw new Error('Invalid network: metadata.description is required.');
    }
    if (!Array.isArray(def.tools) || def.tools.length === 0) {
      throw new Error('Invalid network: tools must be a non-empty array of agents.');
    }
    var names = {};
    def.tools.forEach(function (agent) {
      if (!agent || typeof agent.name !== 'string' || !agent.name) {
        throw new Error('Invalid network: every agent needs a non-empty name.');
      }
      if (names[agent.name]) {
        throw new Error('Invalid network: duplicate agent name "' + agent.name + '".');
      }
      names[agent.name] = true;
      if (!agent.function || typeof agent.function.description !== 'string' || !agent.function.description) {
        throw new Error('Invalid network: agent "' + agent.name + '" needs function.description.');
      }
      if (!agent.function.parameters || agent.function.parameters.type !== 'object') {
        throw new Error('Invalid network: agent "' + agent.name + '" needs function.parameters as a JSON Schema object.');
      }
      if (typeof agent.instructions !== 'string') {
        throw new Error('Invalid network: agent "' + agent.name + '" needs instructions as a string.');
      }
      if (!Array.isArray(agent.tools)) {
        throw new Error('Invalid network: agent "' + agent.name + '" needs a tools array.');
      }
      agent.tools.forEach(function (ref) {
        if (typeof ref !== 'string' || !ref) {
          throw new Error('Invalid network: agent "' + agent.name + '" has an empty tool reference.');
        }
        if (isHttpUrl(ref)) return; // peer-network URL: resolved at call time
        if (names[ref] || def.tools.some(function (a) { return a.name === ref; })) return; // internal agent
        // Symbolic peer reference: must resolve through links.json.
        if (links && links.networks) {
          var resolved = null;
          Object.keys(links.networks).forEach(function (netName) {
            var map = links.networks[netName] || {};
            if (map[ref]) resolved = map[ref];
          });
          if (resolved) return;
        }
        throw new Error('Invalid network: agent "' + agent.name + '" references unknown agent or peer "' + ref + '".');
      });
      if (agent['x-runtime'] !== undefined && typeof agent['x-runtime'] !== 'object') {
        throw new Error('Invalid network: agent "' + agent.name + '" has an unsupported x-runtime definition.');
      }
    });
    return def;
  }

  function createRuntime(opts) {
    opts = opts || {};
    var fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!fetchImpl) throw new Error('No fetch implementation available.');
    var agents = opts.agents || null; // OpenTriageAgents module (deterministic implementations)
    var links = opts.links || null;
    var manifest = opts.manifest || null;
    var siteBase = opts.siteBase || '';
    var onTrace = opts.onTrace || function () {};
    var requestConsent = opts.requestConsent || function () { return Promise.resolve(false); };
    var requestActionConfirm = opts.requestActionConfirm || function () { return Promise.resolve(false); };
    var createPeerFrame = opts.createPeerFrame || null;
    var nowFn = opts.now || function () { return new Date(); };

    var trace = [];
    function log(kind, detail) {
      var entry = { t: new Date().toISOString(), kind: kind, detail: detail || {} };
      trace.push(entry);
      try { onTrace(entry); } catch (e) { /* tracing must never break a run */ }
    }

    async function fetchJson(url, timeoutMs) {
      var controller = null;
      var timer = null;
      var signal;
      if (typeof AbortController !== 'undefined') {
        controller = new AbortController();
        signal = controller.signal;
        timer = setTimeout(function () { controller.abort(); }, timeoutMs || FETCH_TIMEOUT_MS);
      }
      try {
        var res = await fetchImpl(url, { credentials: 'omit', signal: signal });
        if (!res.ok) throw new Error('GET ' + url + ' failed with HTTP ' + res.status + '.');
        return await res.json();
      } catch (e) {
        if (e && e.name === 'AbortError') throw new Error('GET ' + url + ' timed out.');
        throw e;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function loadSiteManifest(baseUrl) {
      var url = joinUrl(baseUrl, 'agent-manifest.json');
      log('manifest', { url: url });
      var doc = await fetchJson(url);
      if (!doc || !Array.isArray(doc.networks) || doc.networks.length === 0) {
        throw new Error('Invalid manifest at ' + url + ': networks must be a non-empty array.');
      }
      doc.networks.forEach(function (n) {
        if (!n.name || !n.front_man || !n.hocon) {
          throw new Error('Invalid manifest entry: each network needs name, front_man, and hocon.');
        }
      });
      return doc;
    }

    async function loadNetwork(doc, networkName, baseUrl) {
      var entry = null;
      doc.networks.forEach(function (n) { if (n.name === networkName) entry = n; });
      if (!entry) throw new Error('Network "' + networkName + '" is not listed in the manifest.');
      var url = joinUrl(baseUrl, entry.hocon);
      log('network', { name: networkName, url: url, frontAgent: entry.front_man });
      var def = await fetchJson(url);
      validateNetwork(def, links);
      var front = def.tools.filter(function (a) { return a.name === entry.front_man; });
      if (front.length !== 1) {
        throw new Error('Invalid network: front agent "' + entry.front_man + '" is missing or duplicated.');
      }
      log('validate', { name: networkName, agents: def.tools.map(function (a) { return a.name; }) });
      return { entry: entry, definition: def };
    }

    function findAction(name) {
      if (!agents) return null;
      var found = null;
      agents.SITE_ACTIONS.forEach(function (a) { if (a.name === name) found = a; });
      return found;
    }

    function findAgent(def, name) {
      var found = null;
      def.tools.forEach(function (a) { if (a.name === name) found = a; });
      return found;
    }

    // --- peer protocol (spec section 3.2) --------------------------------
    async function callPeer(peerUrl, request, state) {
      var split = splitPeerUrl(peerUrl);
      if (!split) throw new Error('Invalid peer URL: ' + peerUrl);
      var origin = null;
      try { origin = new URL(split.base).origin; } catch (e) { /* handled below */ }
      var policy = (manifest && manifest.peer_policy) || { mode: 'closed' };
      var allowed = (manifest && manifest.allowed_peers) || [];
      if (policy.mode !== 'open' && allowed.indexOf(origin) === -1) {
        log('peer-denied', { origin: origin, network: split.name });
        throw new Error('Peer origin ' + origin + ' is not allowed by this site\u2019s peer policy.');
      }
      if (state.peerHops >= MAX_PEER_HOPS) {
        throw new Error('Peer hop budget exceeded (max ' + MAX_PEER_HOPS + ' per turn).');
      }
      var consent = await requestConsent({
        origin: origin, network: split.name,
        purpose: 'Run the "' + split.name + '" agent network from ' + origin + ' in this browser.',
        preview: String(request).slice(0, 140)
      });
      log('peer-consent', { origin: origin, network: split.name, granted: !!consent });
      if (!consent) {
        return { text: 'The user declined to contact ' + origin + '.', declined: true, structured: null };
      }
      // Fetch and validate the peer's published artifacts before running it.
      var peerManifest = await loadSiteManifest(split.base);
      var peerEntry = null;
      peerManifest.networks.forEach(function (n) { if (n.name === split.name) peerEntry = n; });
      if (!peerEntry) {
        throw new Error('Peer site ' + origin + ' does not publish a network named "' + split.name + '".');
      }
      var peerDefUrl = joinUrl(split.base, peerEntry.hocon);
      var peerDef = await fetchJson(peerDefUrl);
      validateNetwork(peerDef, null);
      var peerFront = peerDef.tools.filter(function (a) { return a.name === peerEntry.front_man; });
      if (peerFront.length !== 1) {
        throw new Error('Peer network "' + split.name + '" has no valid front agent.');
      }
      log('peer-fetch', { origin: origin, network: split.name, frontAgent: peerEntry.front_man });
      if (!createPeerFrame) {
        throw new Error('Peer execution needs a browser bridge frame; none was provided.');
      }
      state.peerHops += 1;
      var result = await createPeerFrame(split.base, split.name, request, FETCH_TIMEOUT_MS);
      log('peer-result', { origin: origin, network: split.name, ok: !!result && !result.error });
      if (result && result.error) throw new Error('Peer network reported: ' + result.error);
      return { text: result.text, structured: result.structured || null };
    }

    // --- one turn ----------------------------------------------------------
    function makeState(network) {
      return {
        network: network,
        steps: 0,
        depth: 0,
        peerHops: 0,
        maxSteps: (network.definition && network.definition.max_steps) || 12,
        startedAt: Date.now()
      };
    }

    function checkBudgets(state) {
      if (state.steps >= state.maxSteps) {
        throw new Error('Execution budget exceeded: max ' + state.maxSteps + ' steps per turn.');
      }
      if (Date.now() - state.startedAt > TURN_TIMEOUT_MS) {
        throw new Error('Execution budget exceeded: turn took longer than ' + Math.round(TURN_TIMEOUT_MS / 1000) + 's.');
      }
    }

    async function callAction(name, args, state) {
      checkBudgets(state);
      var action = findAction(name);
      if (!action) throw new Error('Unknown site action "' + name + '".');
      var checked = validateArgs(action.parameters, args || {});
      if (!checked.ok) throw new Error('Invalid arguments for "' + name + '": ' + checked.reason);
      if (action.effect === 'write' || action.effect === 'irreversible') {
        var ok = await requestActionConfirm({ action: name, args: args || {}, effect: action.effect });
        log('action-confirm', { action: name, effect: action.effect, granted: !!ok });
        if (!ok) return { ok: false, cancelled: true, reason: 'The visitor declined.' };
      }
      state.steps += 1;
      log('action-call', { action: name, effect: action.effect });
      var result = await action.handler(args || {}, { now: nowFn() });
      log('action-receipt', { action: name, ok: !!(result && result.ok !== false) });
      return result;
    }

    async function callAgent(def, agentName, request, state) {
      checkBudgets(state);
      var agent = findAgent(def, agentName);
      if (!agent) throw new Error('Unknown agent "' + agentName + '".');
      if (state.depth >= MAX_DEPTH) {
        throw new Error('Delegation depth exceeded (max ' + MAX_DEPTH + ').');
      }
      state.steps += 1;
      state.depth += 1;
      log('agent-call', { agent: agentName, depth: state.depth });
      try {
        var binding = agent['x-runtime'] || {};
        var handlerName = binding.deterministic;
        var handler = agents && handlerName && agents.AGENT_HANDLERS[handlerName];
        if (handler) {
          var deps = makeDeps(def, state);
          var out = await handler(deps, { request: request });
          return out;
        }
        // No deterministic implementation: fall through to the LLM path.
        if (state.llm) return await runAgentWithLlm(def, agent, request, state);
        throw new Error('Agent "' + agentName + '" has no deterministic implementation and no LLM is configured.');
      } finally {
        state.depth -= 1;
      }
    }

    function makeDeps(def, state) {
      return {
        now: nowFn(),
        peerUrl: resolvePeerUrl(def, state),
        callAction: function (name, args) { return callAction(name, args, state); },
        callAgent: function (name, request) { return callAgent(def, name, request, state); },
        callPeer: function (url, request) { return callPeer(url, request, state); }
      };
    }

    function resolvePeerUrl(def, state) {
      // The front agent's tools may name a peer network URL directly, or a
      // symbolic name resolved through links.json.
      var front = def.tools.filter(function (a) { return a.name === state.network.entry.front_man; })[0];
      if (!front) return null;
      for (var i = 0; i < front.tools.length; i++) {
        var ref = front.tools[i];
        if (isHttpUrl(ref)) return ref;
        if (links && links.networks) {
          var map = links.networks[state.network.entry.name] || {};
          if (map[ref]) return map[ref];
        }
      }
      return null;
    }

    // --- LLM mode (BYOK, OpenAI-compatible) -------------------------------
    function llmTools(def, currentAgentName) {
      var tools = [];
      if (agents) {
        agents.SITE_ACTIONS.forEach(function (a) {
          tools.push({ type: 'function', function: {
            name: 'website_' + a.name,
            description: a.description + ' Effect: ' + a.effect + '.',
            parameters: a.parameters || { type: 'object', properties: {} }
          } });
        });
      }
      def.tools.forEach(function (a) {
        if (a.name === currentAgentName) return;
        tools.push({ type: 'function', function: {
          name: 'call_' + a.name,
          description: 'Delegate to the ' + a.name + ' agent: ' + a.function.description,
          parameters: { type: 'object', properties: {
            request: { type: 'string', description: 'What the agent should do, in plain language.' }
          }, required: ['request'] }
        } });
      });
      tools.push({ type: 'function', function: {
        name: 'call_peer',
        description: 'Ask the linked peer agent network. The visitor must agree first; the runtime asks them.',
        parameters: { type: 'object', properties: {
          request: { type: 'string', description: 'The request for the peer network, under 140 characters.' }
        }, required: ['request'] }
      } });
      return tools;
    }

    async function runAgentWithLlm(def, agent, request, state) {
      var llm = state.llm;
      if (!llm || !llm.baseUrl || !llm.model) {
        throw new Error('LLM mode needs a router base URL and a model. Set them in Model settings.');
      }
      if (!llm.apiKey) {
        throw new Error('No API key configured for ' + llm.baseUrl + '. Add a key in Model settings, or switch back to deterministic mode.');
      }
      var messages = [
        { role: 'system', content: agent.instructions },
        { role: 'user', content: String(request) }
      ];
      var tools = llmTools(def, agent.name);
      for (var step = 0; step < state.maxSteps; step++) {
        checkBudgets(state);
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, FETCH_TIMEOUT_MS);
        var res;
        try {
          res = await fetchImpl(llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + llm.apiKey },
            body: JSON.stringify({ model: llm.model, messages: messages, tools: tools, tool_choice: 'auto' }),
            signal: controller.signal
          });
        } catch (e) {
          throw new Error('Model call failed: ' + (e && e.message ? e.message : String(e)));
        } finally { clearTimeout(timer); }
        if (!res.ok) {
          var body = '';
          try { body = await res.text(); } catch (e) { /* ignore */ }
          throw new Error('Model call failed with HTTP ' + res.status + ': ' + body.slice(0, 200));
        }
        var data = await res.json();
        var choice = data && data.choices && data.choices[0];
        var msg = choice && choice.message;
        if (!msg) throw new Error('Model returned no message.');
        messages.push(msg);
        state.steps += 1;
        if (!msg.tool_calls || msg.tool_calls.length === 0) {
          return { text: msg.content || '', structured: null };
        }
        for (var i = 0; i < msg.tool_calls.length; i++) {
          var call = msg.tool_calls[i];
          var fnName = call.function && call.function.name;
          var fnArgs = {};
          try { fnArgs = JSON.parse(call.function.arguments || '{}'); } catch (e) {
            throw new Error('Model sent invalid tool arguments for ' + fnName + '.');
          }
          var result;
          if (fnName === 'call_peer') {
            var peerUrl = resolvePeerUrl(def, state);
            if (!peerUrl) throw new Error('No peer network is linked from this network.');
            result = await callPeer(peerUrl, fnArgs.request, state);
            result = { ok: true, text: result.text };
          } else if (fnName && fnName.indexOf('call_') === 0) {
            var target = fnName.slice(5);
            result = await callAgent(def, target, fnArgs.request, state);
            result = { ok: true, text: result.text, structured: result.structured };
          } else if (fnName && fnName.indexOf('website_') === 0) {
            result = await callAction(fnName.slice(8), fnArgs, state);
          } else {
            throw new Error('Model called unknown tool "' + fnName + '".');
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
      throw new Error('Execution budget exceeded: max ' + state.maxSteps + ' model steps per turn.');
    }

    async function run(network, request, llm) {
      var state = makeState(network);
      state.llm = llm || null;
      var def = network.definition;
      var frontName = network.entry.front_man;
      log('router', { mode: llm ? 'llm' : 'deterministic', baseUrl: llm ? llm.baseUrl : null, model: llm ? llm.model : null });
      try {
        var front = findAgent(def, frontName);
        var binding = (front && front['x-runtime']) || {};
        if (binding.deterministic && agents && agents.AGENT_HANDLERS[binding.deterministic] && !llm) {
          var out = await callAgent(def, frontName, request, state);
          return { text: out.text, structured: out.structured || null, trace: trace };
        }
        if (llm) {
          var llmOut = await runAgentWithLlm(def, front, request, state);
          return { text: llmOut.text, structured: llmOut.structured || null, trace: trace };
        }
        throw new Error('Front agent "' + frontName + '" cannot run: no deterministic implementation and no LLM configured.');
      } catch (e) {
        log('error', { message: e && e.message ? e.message : String(e) });
        throw e;
      }
    }

    // Single site-action call from the page (for example the "Save draft"
    // button). Same validation and confirmation as an agent-initiated call.
    async function callSiteAction(name, args) {
      var state = { network: null, steps: 0, depth: 0, peerHops: 0, maxSteps: 12, startedAt: Date.now(), llm: null };
      return callAction(name, args, state);
    }

    // Direct peer-network call from the page (the peer panel's custom URL).
    // Same policy, consent, and validation as an agent-initiated call.
    async function callPeerNetwork(peerUrl, request) {
      var state = { network: null, steps: 0, depth: 0, peerHops: 0, maxSteps: 12, startedAt: Date.now(), llm: null };
      return callPeer(peerUrl, request, state);
    }

    return {
      trace: trace,
      loadSiteManifest: loadSiteManifest,
      loadNetwork: loadNetwork,
      validateNetwork: validateNetwork,
      callPeer: callPeer,
      callSiteAction: callSiteAction,
      callPeerNetwork: callPeerNetwork,
      run: run,
      // exposed for tests
      _validateArgs: validateArgs,
      _splitPeerUrl: splitPeerUrl
    };
  }

  return { createRuntime: createRuntime, validateNetwork: validateNetwork };
});
