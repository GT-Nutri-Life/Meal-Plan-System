/*!
 * GT Nutri Life — "where I left off".
 * ---------------------------------------------------------------------------
 * The shared clinical record (assets/gt-context.js) carries a *patient* from
 * tool to tool: a named vocabulary of about forty fields, deliberately small,
 * because everything in it has to mean the same thing in every subsystem.
 *
 * That is not the same thing as a tool's own working state. The Dietary
 * Nutrition Assessment's exchange table — which foods, how many exchanges of
 * each, their edited macros — is the substance of that assessment and belongs
 * to no other tool, so it was never in the record, and closing the tab lost
 * it. An hour of allocation, gone to a stray refresh.
 *
 * This is the other half: each tool's own last state, saved under the account
 * using it, restored when they come back.
 *
 *   localStorage   immediate, survives a refresh, works signed out and offline
 *   gt_tool_drafts mirrored per account, so the work follows them to another
 *                  machine (schema in docs/supabase-schema.sql)
 *
 * Both are written on every change; the newer of the two wins on return. The
 * cloud half is strictly an upgrade: if the table has not been created, or
 * the project is unreachable, or nobody is signed in, the local half still
 * does its job and the page never hears about it.
 *
 *   GTDraft.attach({ tool, capture, restore })
 *
 * `capture` returns a JSON-able snapshot; `restore` puts one back. The layer
 * decides when to call them.
 */
(function (root) {
  'use strict';
  if (root.GTDraft) return;

  var doc = root.document;
  var TABLE = 'gt_tool_drafts';
  var VERSION = 1;
  var SAVE_DEBOUNCE = 700;      // after typing stops
  var CLOUD_DEBOUNCE = 2500;    // matches the clinical record's own cadence

  /* The cloud half is optional. The moment it tells us the table is not there
     — or that we may not read it — we stop asking, for the rest of the page's
     life, rather than firing a failing request at every keystroke. */
  var cloudOff = false;

  function lsKey(tool) { return 'gt-draft:' + tool; }

  function sb() {
    return (root.GTAuth && root.GTAuth.client && root.GTAuth.client()) || null;
  }

  /*
   * Wait for the auth client rather than assuming it.
   *
   * assets/gt-auth.js is not a tag on the page: the switcher fetches it, so
   * it lands some time after DOMContentLoaded — which is exactly when a tool
   * attaches and asks for its draft. Checking once and giving up meant the
   * read always ran before there was a client and always returned nothing,
   * while the save, debounced by two and a half seconds, worked fine. The
   * effect was a draft that saved to the account and would only ever restore
   * from the browser it was typed in.
   */
  function waitForClient(ms) {
    var found = sb();
    if (found) return Promise.resolve(found);
    return new Promise(function (resolve) {
      var waited = 0, step = 120;
      var t = setInterval(function () {
        var c = sb();
        if (c || (waited += step) >= ms) { clearInterval(t); resolve(c || null); }
      }, step);
    });
  }

  async function currentUser() {
    var client = sb();
    if (!client) return null;
    try {
      var got = await client.auth.getUser();
      return (got && got.data && got.data.user) || null;
    } catch (e) { return null; }
  }

  /*
   * A missing table is a deployment state, not a bug: the page ships before
   * the migration is run. PostgREST reports it as 404/PGRST205, Postgres as
   * 42P01, and a locked-down project as 42501. None of them are worth a retry.
   */
  function fatal(error) {
    if (!error) return false;
    var code = String(error.code || '');
    return code === '42P01' || code === 'PGRST205' || code === 'PGRST116' ||
           code === '42501' || /does not exist|not find the table/i.test(error.message || '');
  }

  function readLocal(tool) {
    try {
      var raw = localStorage.getItem(lsKey(tool));
      if (!raw) return null;
      var env = JSON.parse(raw);
      if (!env || env.v !== VERSION || !env.state) return null;
      return env;
    } catch (e) { return null; }
  }

  function writeLocal(tool, env) {
    try { localStorage.setItem(lsKey(tool), JSON.stringify(env)); } catch (e) {}
  }

  async function readCloud(tool) {
    if (cloudOff) return null;
    var client = await waitForClient(8000);
    if (!client) return null;
    var user = await currentUser();
    if (!user) return null;
    try {
      var res = await client.from(TABLE)
        .select('state,updated_at').eq('user_id', user.id).eq('tool', tool).maybeSingle();
      if (res.error) { if (fatal(res.error)) cloudOff = true; return null; }
      if (!res.data || !res.data.state) return null;
      var env = res.data.state;
      if (!env || env.v !== VERSION || !env.state) return null;
      return { v: VERSION, state: env.state, at: res.data.updated_at || env.at };
    } catch (e) { return null; }
  }

  async function writeCloud(tool, env) {
    if (cloudOff) return false;
    var client = sb();
    if (!client) return false;
    var user = await currentUser();
    if (!user) return false;
    try {
      var res = await client.from(TABLE).upsert(
        { user_id: user.id, tool: tool, state: env },
        { onConflict: 'user_id,tool' }
      );
      if (res && res.error) { if (fatal(res.error)) cloudOff = true; return false; }
      return true;
    } catch (e) { return false; }
  }

  function newer(a, b) {
    if (!a) return b;
    if (!b) return a;
    return (Date.parse(b.at || 0) || 0) > (Date.parse(a.at || 0) || 0) ? b : a;
  }

  /* ---------------------------------------------------------------------- */

  function attach(opts) {
    var tool = opts.tool;
    var capture = opts.capture;
    var restore = opts.restore;
    if (!tool || typeof capture !== 'function' || typeof restore !== 'function') return null;

    var saveTimer = null, cloudTimer = null;
    var armed = false;          // nothing is saved until the page says it is ready
    var dirtied = false;        // has the clinician touched anything since load?
    var listeners = [];

    function snapshot() {
      var state;
      try { state = capture(); } catch (e) { return null; }
      if (!state) return null;
      return { v: VERSION, state: state, at: new Date().toISOString() };
    }

    function saveNow() {
      if (!armed) return null;
      var env = snapshot();
      if (!env) return null;
      writeLocal(tool, env);
      if (cloudTimer) clearTimeout(cloudTimer);
      cloudTimer = setTimeout(function () { writeCloud(tool, env); }, CLOUD_DEBOUNCE);
      notify(env);
      return env;
    }

    function touch() {
      dirtied = true;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNow, SAVE_DEBOUNCE);
    }

    function notify(env, why) {
      listeners.forEach(function (fn) { try { fn(env, why || 'saved'); } catch (e) {} });
    }

    function put(env) {
      if (!env || !env.state) return false;
      try { restore(env.state); } catch (e) { return false; }
      return true;
    }

    /*
     * Restore in two passes.
     *
     * The local copy is there synchronously, so it goes back before the page
     * is interactive and the clinician never sees an empty form blink. The
     * cloud copy arrives later; it is only applied if it is genuinely newer
     * AND nothing has been typed in the meantime, because overwriting what
     * someone is in the middle of entering would be worse than being a little
     * out of date on a second machine.
     */
    var local = readLocal(tool);
    var restoredFrom = null;
    if (local && put(local)) restoredFrom = 'local';
    armed = true;

    readCloud(tool).then(function (cloud) {
      if (!cloud) return;
      if (dirtied) return;
      if (newer(local, cloud) !== cloud) return;
      if (put(cloud)) { restoredFrom = 'cloud'; writeLocal(tool, cloud); notify(cloud, 'restored-cloud'); }
    });

    /* Everything the page does ends in an input or change event somewhere,
       including the exchange steppers and rows added or removed, so one pair
       of listeners in the capture phase covers the tool without it having to
       remember to call us. */
    function on(type) {
      doc.addEventListener(type, function () { touch(); }, true);
    }
    on('input'); on('change');

    /* A tab closed mid-keystroke should not lose the last few hundred ms. */
    root.addEventListener('pagehide', function () {
      if (saveTimer) { clearTimeout(saveTimer); saveNow(); }
    });

    var api = {
      tool: tool,
      save: saveNow,
      touch: touch,
      /** Forget this tool's draft, here and in the account. */
      clear: function () {
        if (saveTimer) clearTimeout(saveTimer);
        if (cloudTimer) clearTimeout(cloudTimer);
        try { localStorage.removeItem(lsKey(tool)); } catch (e) {}
        (async function () {
          if (cloudOff) return;
          var client = sb(); if (!client) return;
          var user = await currentUser(); if (!user) return;
          try { await client.from(TABLE).delete().eq('user_id', user.id).eq('tool', tool); }
          catch (e) {}
        })();
        notify(null, 'cleared');
      },
      /** Where the state on screen came from: 'local', 'cloud' or null. */
      restoredFrom: function () { return restoredFrom; },
      /** fn(envelope, why) — why is 'saved', 'restored-cloud', or 'cleared'. */
      onSave: function (fn) { if (typeof fn === 'function') listeners.push(fn); },
      /** Whether the cloud half is usable at all (false once the table 404s). */
      cloudAvailable: function () { return !cloudOff; }
    };
    root.GTDraft.current = api;
    return api;
  }

  root.GTDraft = { attach: attach, current: null,
    cloudAvailable: function () { return !cloudOff; } };
})(typeof window !== 'undefined' ? window : globalThis);
