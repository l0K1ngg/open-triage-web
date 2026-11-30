/* Agent bridge: runs this site's network for a caller on another origin.
 * Loaded in a hidden iframe by the caller's runtime (see runtime.js
 * createPeerFrame). Protocol:
 *   caller -> { type: 'ping' }                          => { type: 'peer-ready' }
 *   caller -> { type: 'run-peer', requestId, network, request }
 *      => { type: 'peer-result', requestId, text, structured }
 *      or { type: 'peer-result', requestId, error }
 * The bridge only answers origins listed in this site's own
 * agent-manifest.json "allowed_peers", and only runs networks the manifest
 * actually publishes (exact name match). Writes from a peer are denied.
 */
(function () {
  'use strict';

  var manifestPromise = null;

  function loadOwnManifest() {
    if (!manifestPromise) {
      // agent-manifest.json sits at the site root; this page is at /bridge/.
      manifestPromise = fetch('../agent-manifest.json', { credentials: 'omit' })
        .then(function (res) {
          if (!res.ok) throw new Error('Bridge could not load agent-manifest.json (HTTP ' + res.status + ').');
          return res.json();
        });
    }
    return manifestPromise;
  }

  function reply(source, origin, msg) {
    try { source.postMessage(msg, origin); } catch (e) { /* caller is gone */ }
  }

  async function runPeer(networkName, request) {
    var manifest = await loadOwnManifest();
    // This page lives at /bridge/; the site root is one level up. Resolve
    // against it, never against the domain root (breaks on subpath hosting).
    var siteBase = new URL('../', window.location.href).href;
    var runtime = window.OpenTriageRuntime.createRuntime({
      agents: window.OpenTriageAgents,
      manifest: manifest,
      siteBase: siteBase,
      requestConsent: function () { return Promise.resolve(false); },
      requestActionConfirm: function () { return Promise.resolve(false); },
      createPeerFrame: null
    });
    var network = await runtime.loadNetwork(manifest, networkName, siteBase);
    var out = await runtime.run(network, request, null);
    return { text: out.text, structured: out.structured || null };
  }

  window.addEventListener('message', function (event) {
    var data = event.data || {};
    if (data.type === 'ping') {
      reply(event.source, event.origin, { type: 'peer-ready' });
      return;
    }
    if (data.type !== 'run-peer') return;
    loadOwnManifest().then(function (manifest) {
      var allowed = (manifest && manifest.allowed_peers) || [];
      if (allowed.indexOf(event.origin) === -1) {
        reply(event.source, event.origin, { type: 'peer-result', requestId: data.requestId, error: 'Origin ' + event.origin + ' is not allowed by this site\u2019s peer policy.' });
        return;
      }
      runPeer(data.network, data.request).then(function (out) {
        reply(event.source, event.origin, { type: 'peer-result', requestId: data.requestId, text: out.text, structured: out.structured });
      }).catch(function (err) {
        reply(event.source, event.origin, { type: 'peer-result', requestId: data.requestId, error: err && err.message ? err.message : String(err) });
      });
    }).catch(function (err) {
      reply(event.source, event.origin, { type: 'peer-result', requestId: data.requestId, error: err && err.message ? err.message : String(err) });
    });
  });
})();
