/*!
 * GT Nutri Life — "where I left off", with a way back.
 * ---------------------------------------------------------------------------
 * The shared clinical record (assets/gt-context.js) carries a *patient* from
 * tool to tool. This carries a *tool's own working state*: the Dietary
 * Nutrition Assessment's exchange table is the substance of that assessment
 * and belongs to no other tool, so it was never in the record and a refresh
 * lost it.
 *
 * Keeping the last state is not enough on its own, because of how the last
 * state can go wrong:
 *
 *     the page is refreshed -> it comes up empty for any reason at all
 *     -> the autosave faithfully writes that emptiness over an hour of work
 *
 * An autosave with no memory turns one bad second into permanent loss. So
 * this layer does three things rather than one:
 *
 *   1. Saves. localStorage on every change; the account a second later, and
 *      at once when the tab is hidden, closed or blurred, so what reaches the
 *      cloud is the last edit rather than the last edit before a pause.
 *
 *   2. Refuses to save emptiness over substance. A capture that has nothing
 *      in it, when what is stored has plenty, is not an edit — it is a page
 *      that failed to restore. It is dropped, and the page is told. Only an
 *      explicit "clear" from the clinician can empty a draft.
 *
 *   3. Keeps a history anyway, because rule 2 cannot catch everything. Every
 *      meaningful state is a revision, local and in the account, and any of
 *      them can be restored. A save that loses ground always records what it
 *      displaced first, so there is always something to go back to.
 *
 *   GTDraft.attach({ tool, capture, restore, substance })
 *
 * Schema for the two tables: docs/supabase-schema.sql.
 */
(function (root) {
  'use strict';
  if (root.GTDraft) return;

  var doc = root.document;
  var TABLE = 'gt_tool_drafts';
  var REVISIONS = 'gt_tool_revisions';
  var VERSION = 1;

  var SAVE_DEBOUNCE = 400;     // local, after typing stops
  var CLOUD_DEBOUNCE = 1000;   // the account, after typing stops
  var REVISION_GAP = 20000;    // a new revision at most this often while typing
  var KEEP_LOCAL = 25;         // revisions kept in this browser
  var KEEP_CLOUD = 50;         // revisions kept in the account

  var cloudOff = false;

  function lsKey(tool) { return 'gt-draft:' + tool; }
  function histKey(tool) { return 'gt-draft-history:' + tool; }

  function sb() {
    return (root.GTAuth && root.GTAuth.client && root.GTAuth.client()) || null;
  }

  /*
   * assets/gt-auth.js is fetched by the switcher rather than being a tag on
   * the page, so it lands after DOMContentLoaded — which is when a tool
   * attaches. Checking once and giving up means every read runs before there
   * is a client and comes back empty.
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

  /* A table that has not been created yet is a deployment state, not a bug:
     the page ships before the migration is run. None of these is worth a
     retry, so the cloud half switches itself off for the life of the page. */
  function fatal(error) {
    if (!error) return false;
    var code = String(error.code || '');
    return code === '42P01' || code === 'PGRST205' || code === 'PGRST116' ||
           code === '42501' || /does not exist|not find the table/i.test(error.message || '');
  }

  /*
   * How much is actually filled in.
   *
   * This is the number the empty-overwrite guard turns on, so a tool that
   * opens with a populated scaffold — the assessment's seventeen food rows
   * exist before anyone types — must supply its own, counting what the
   * clinician entered rather than what the page shipped with. The default is
   * for simpler tools: every non-blank string and non-zero number.
   */
  function defaultSubstance(state) {
    var n = 0;
    (function walk(v) {
      if (v === null || v === undefined) return;
      if (typeof v === 'string') { if (v.trim()) n++; return; }
      if (typeof v === 'number') { if (v !== 0 && !isNaN(v)) n++; return; }
      if (typeof v === 'boolean') return;         // an untouched checkbox is not substance
      if (Array.isArray(v)) { v.forEach(walk); return; }
      if (typeof v === 'object') { Object.keys(v).forEach(function (k) { walk(v[k]); }); }
    })(state);
    return n;
  }

  function sameState(a, b) {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; }
  }

  /* ---------------------------------------------------------- local store */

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

  function readHistory(tool) {
    try {
      var raw = localStorage.getItem(histKey(tool));
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }

  function writeHistory(tool, list) {
    try { localStorage.setItem(histKey(tool), JSON.stringify(list.slice(0, KEEP_LOCAL))); }
    catch (e) {
      /* The exchange table is not small and a browser's quota is not large.
         Losing the oldest revisions is much better than losing the newest, so
         halve the list and try again rather than giving up on history. */
      try { localStorage.setItem(histKey(tool), JSON.stringify(list.slice(0, Math.max(3, Math.floor(KEEP_LOCAL / 2))))); }
      catch (e2) {}
    }
  }

  /* ---------------------------------------------------------- cloud store */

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
      return { v: VERSION, state: env.state, at: res.data.updated_at || env.at,
               substance: env.substance };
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

  async function pushRevision(tool, env, reason) {
    if (cloudOff) return false;
    var client = sb();
    if (!client) return false;
    var user = await currentUser();
    if (!user) return false;
    try {
      var res = await client.from(REVISIONS).insert({
        user_id: user.id, tool: tool, state: env,
        substance: env.substance || 0, reason: reason || 'edit'
      });
      if (res && res.error) { if (fatal(res.error)) cloudOff = true; return false; }
      return true;
    } catch (e) { return false; }
  }

  async function listCloudRevisions(tool, limit) {
    if (cloudOff) return [];
    var client = await waitForClient(8000);
    if (!client) return [];
    var user = await currentUser();
    if (!user) return [];
    try {
      var res = await client.from(REVISIONS)
        .select('id,state,substance,reason,created_at')
        .eq('user_id', user.id).eq('tool', tool)
        .order('created_at', { ascending: false })
        .limit(limit || KEEP_CLOUD);
      if (res.error) { if (fatal(res.error)) cloudOff = true; return []; }
      return (res.data || []).map(function (r) {
        /* created_at is the database's own, but fall back to the time the
           envelope carries rather than rendering "Invalid Date" at someone. */
        return { id: 'c' + r.id, at: r.created_at || (r.state && r.state.at) || null,
                 substance: r.substance,
                 reason: r.reason, where: 'cloud',
                 state: r.state && r.state.state ? r.state.state : null };
      }).filter(function (r) { return !!r.state; });
    } catch (e) { return []; }
  }

  /* ---------------------------------------------------------------------- */

  function newer(a, b) {
    if (!a) return b;
    if (!b) return a;
    return (Date.parse(b.at || 0) || 0) > (Date.parse(a.at || 0) || 0) ? b : a;
  }

  function attach(opts) {
    var tool = opts.tool;
    var capture = opts.capture;
    var restore = opts.restore;
    var measure = typeof opts.substance === 'function' ? opts.substance : defaultSubstance;
    if (!tool || typeof capture !== 'function' || typeof restore !== 'function') return null;

    var saveTimer = null, cloudTimer = null;
    var armed = false;
    var dirtied = false;            // has anything changed since the page opened?
    /*
     * Has a *person* changed anything, as opposed to the page changing
     * itself? assets/gt-context.js prefills from the shared clinical record
     * by writing values and dispatching input events, so "an input event
     * happened" says nothing about whether a clinician was involved.
     * isTrusted does: the browser sets it only for real user interaction.
     */
    var humanEdited = false;
    var applying = false;           // a restore is writing to the form right now
    var listeners = [];
    var current = null;             // the envelope last accepted
    var lastRevisionAt = 0;
    var lastBlocked = null;         // the capture the guard refused, for reporting
    /*
     * The high-water mark of what is SAVED, which is not the same as what is
     * on screen — and the difference is the whole bug. When a refresh leaves
     * the page blank, nothing is on screen to compare against, so a guard
     * that only knew `current` saw an empty form replacing an empty form and
     * waved it through. This remembers what is in the store even when the
     * restore that should have put it on screen did not happen.
     */
    var storedSubstance = 0;
    var cloudSettled = false;       // has the cloud read come back yet?

    function measured(state) {
      try { return measure(state); } catch (e) { return defaultSubstance(state); }
    }

    function envelope(state) {
      return { v: VERSION, state: state, at: new Date().toISOString(),
               substance: measured(state) };
    }

    function notify(env, why, extra) {
      listeners.forEach(function (fn) {
        try { fn(env, why || 'saved', extra || {}); } catch (e) {}
      });
    }

    /* ---- history ---- */

    function recordRevision(env, reason, force) {
      if (!env) return;
      var list = readHistory(tool);
      if (!force && list.length && sameState(list[0].state, env.state)) return;
      if (!force && list.length && (Date.now() - lastRevisionAt) < REVISION_GAP) {
        /* Still typing: replace the newest revision rather than adding one per
           keystroke. The one before it — the last settled state — is intact. */
        list[0] = { at: env.at, substance: env.substance, reason: reason || 'edit',
                    state: env.state, where: 'local' };
        writeHistory(tool, list);
        return;
      }
      list.unshift({ at: env.at, substance: env.substance, reason: reason || 'edit',
                     state: env.state, where: 'local' });
      writeHistory(tool, list);
      lastRevisionAt = Date.now();
      if (!cloudOff) pushRevision(tool, env, reason || 'edit');
    }

    /* ---- saving ---- */

    /*
     * A capture is refused when it would replace substance with nothing and
     * nobody asked for that. This is the whole point of the layer: a page
     * that came up empty after a refresh is not an edit, and the autosave
     * must not treat it as one.
     *
     * `explicit` is how the page says the clinician really did mean it —
     * Clear form, Forget saved — and that always goes through.
     */
    function wouldLose(next) {
      var now = next.substance || 0;
      var was = Math.max(current ? (current.substance || 0) : 0, storedSubstance);
      /*
       * A page that failed to restore is not always perfectly empty: a tool
       * can ship a prefilled field its own measure still counts. So a
       * substantial draft collapsing to almost nothing is refused as well as
       * one collapsing to nothing — nobody empties eight entries down to one
       * inside a single debounce by typing.
       */
      if (was >= 8 && now <= 1) return true;

      /*
       * Nobody has touched this page, and what it is about to save holds
       * noticeably less than what is already stored. That is not an edit: it
       * is the page having come back with less than it went away with — the
       * patient block refilled from the shared record, say, while the
       * exchange table that took an hour did not come back at all. Refuse
       * it. The moment a clinician actually types, this stops applying and
       * ordinary editing, including deleting things, goes through.
       */
      if (!humanEdited && was >= 4 && now < was * 0.6) return true;

      if (now > 0) return false;              // an edit, whatever else it is
      if (was >= 3) return true;
      /*
       * Nothing is known to be stored yet because the account has not
       * answered. Writing emptiness now would be writing it blind, and the
       * answer is seconds away: hold until it lands.
       */
      return !cloudSettled && !!sb();
    }

    function saveNow(options) {
      if (!armed || applying) return null;
      var o = options || {};
      var state;
      try { state = capture(); } catch (e) { return null; }
      if (!state) return null;
      var env = envelope(state);

      if (!o.explicit && wouldLose(env)) {
        lastBlocked = env;
        /* `current` is null in the very case this guard exists for — the
           restore did not happen, so nothing is on screen to report. What
           was at stake is the stored high-water mark. */
        notify(current, 'blocked', {
          had: Math.max(current ? (current.substance || 0) : 0, storedSubstance),
          got: env.substance
        });
        return null;
      }

      if (current && sameState(current.state, env.state)) return current;

      /* Before anything that loses ground, make sure what it displaces is in
         the history as its own revision — that is what undo restores. */
      var losing = current && env.substance < (current.substance || 0);
      if (losing) recordRevision(current, 'before-' + (o.reason || 'edit'), true);

      current = env;
      storedSubstance = Math.max(storedSubstance, env.substance || 0);
      writeLocal(tool, env);
      recordRevision(env, o.reason || 'edit', !!o.explicit);

      if (cloudTimer) clearTimeout(cloudTimer);
      if (o.flush) writeCloud(tool, env);
      else cloudTimer = setTimeout(function () { writeCloud(tool, env); }, CLOUD_DEBOUNCE);

      notify(env, 'saved', { losing: losing });
      return env;
    }

    function touch(e) {
      if (applying) return;
      dirtied = true;
      if (e && e.isTrusted) humanEdited = true;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(function () { saveNow(); }, SAVE_DEBOUNCE);
    }

    /* The last edit should be in the account, not on its way there, whenever
       the tab stops being looked at. */
    function flush(reason) {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      saveNow({ flush: true, reason: reason || 'edit' });
    }

    /* ---- restoring ---- */

    function put(state, why) {
      if (!state) return false;
      applying = true;
      try { restore(state); } catch (e) { applying = false; return false; }
      applying = false;
      current = envelope(state);
      writeLocal(tool, current);
      notify(current, why || 'restored', {});
      return true;
    }

    var local = readLocal(tool);
    var restoredFrom = null;
    if (local) {
      /* Recorded before the restore is attempted, so it still counts if the
         restore throws or the page quietly fails to apply it. */
      storedSubstance = Math.max(storedSubstance,
        local.substance != null ? local.substance : measured(local.state));
      if (put(local.state, 'restored-local')) restoredFrom = 'local';
    }
    /* The browser may hold no copy while the account holds plenty, and the
       history knows about states this tab never saw. */
    readHistory(tool).forEach(function (r) {
      storedSubstance = Math.max(storedSubstance, r.substance || 0);
    });
    armed = true;

    readCloud(tool).then(function (cloud) {
      cloudSettled = true;
      if (cloud) {
        storedSubstance = Math.max(storedSubstance,
          cloud.substance != null ? cloud.substance : measured(cloud.state));
      }
      if (!cloud) {
        /* Nothing up there, but something down here: the tab that wrote it
           probably died before the cloud write landed. Send it now. */
        if (local && !cloudOff) writeCloud(tool, local);
        return;
      }
      if (dirtied) return;
      var win = newer(local, cloud);
      if (win !== cloud) {
        /* Local is ahead — the previous session's cloud write never made it.
           Close the gap rather than leaving the account behind. */
        if (local) writeCloud(tool, local);
        return;
      }
      if (put(cloud.state, 'restored-cloud')) restoredFrom = 'cloud';
    });

    /* Everything the page does ends in an input or change event somewhere,
       so one pair of listeners covers the tool without it having to remember
       to call us. */
    doc.addEventListener('input', touch, true);
    doc.addEventListener('change', touch, true);

    doc.addEventListener('visibilitychange', function () {
      if (doc.visibilityState === 'hidden') flush('hidden');
    });
    root.addEventListener('pagehide', function () { flush('pagehide'); });
    root.addEventListener('blur', function () { flush('blur'); }, true);

    var api = {
      tool: tool,

      /** Save now. {explicit:true} allows a save that empties the draft. */
      save: function (o) { return saveNow(o); },
      touch: touch,
      flush: flush,

      /** What is on screen, as the layer last accepted it. */
      currentSubstance: function () { return current ? current.substance : 0; },

      /** Every revision, newest first: local merged with the account's. */
      revisions: async function () {
        var localList = readHistory(tool).map(function (r, i) {
          return { id: 'l' + i, at: r.at, substance: r.substance,
                   reason: r.reason, where: 'local', state: r.state };
        });
        var cloudList = await listCloudRevisions(tool);
        var seen = {}, out = [];
        localList.concat(cloudList).forEach(function (r) {
          var k = r.at + ':' + r.substance;
          if (seen[k]) return;
          seen[k] = 1;
          out.push(r);
        });
        return out.sort(function (a, b) {
          return (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0);
        });
      },

      /** Put a revision back on the page. */
      restoreRevision: async function (id) {
        var all = await api.revisions();
        var hit = all.filter(function (r) { return r.id === id; })[0];
        if (!hit) return false;
        /* What is on screen now becomes a revision of its own first, so
           restoring is itself undoable. */
        if (current) recordRevision(current, 'before-restore', true);
        var done = put(hit.state, 'restored-revision');
        if (done) { recordRevision(current, 'restore', true); writeCloud(tool, current); }
        return done;
      },

      /**
       * Step back one state. Used for "that save should not have happened":
       * the most recent revision that differs from what is on screen.
       */
      undo: async function () {
        /*
         * When a save has been refused, nothing was lost — but the screen is
         * showing the blank page that was refused, which to the clinician
         * looks exactly like loss. Putting the accepted state back is the
         * undo they are asking for, and it has to come first: stepping back
         * through revisions here would skip past the very state that is
         * still, correctly, saved.
         */
        var onScreen = null;
        try { onScreen = capture(); } catch (e) {}
        if (current && onScreen && !sameState(onScreen, current.state)) {
          return put(current.state, 'restored-revision');
        }
        var all = await api.revisions();
        for (var i = 0; i < all.length; i++) {
          if (!sameState(all[i].state, current && current.state)) {
            return api.restoreRevision(all[i].id);
          }
        }
        return false;
      },

      /** The capture the guard refused, if the page wants to offer it. */
      blocked: function () { return lastBlocked; },

      /** Forget this tool's draft. History is kept: that is the safety net. */
      clear: function (o) {
        var alsoHistory = o && o.history;
        if (saveTimer) clearTimeout(saveTimer);
        if (cloudTimer) clearTimeout(cloudTimer);
        if (current) recordRevision(current, 'before-clear', true);
        current = null;
        /* The clinician asked for a blank assessment, so a blank one is no
           longer evidence that something went wrong. */
        storedSubstance = 0;
        try { localStorage.removeItem(lsKey(tool)); } catch (e) {}
        if (alsoHistory) { try { localStorage.removeItem(histKey(tool)); } catch (e) {} }
        (async function () {
          if (cloudOff) return;
          var client = sb(); if (!client) return;
          var user = await currentUser(); if (!user) return;
          try { await client.from(TABLE).delete().eq('user_id', user.id).eq('tool', tool); }
          catch (e) {}
          if (alsoHistory) {
            try { await client.from(REVISIONS).delete().eq('user_id', user.id).eq('tool', tool); }
            catch (e) {}
          }
        })();
        notify(null, 'cleared', {});
      },

      restoredFrom: function () { return restoredFrom; },
      /** fn(envelope, why, extra) — why: saved | blocked | cleared | restored* */
      onSave: function (fn) { if (typeof fn === 'function') listeners.push(fn); },
      cloudAvailable: function () { return !cloudOff; }
    };
    root.GTDraft.current = api;
    return api;
  }

  root.GTDraft = { attach: attach, current: null,
    substanceOf: defaultSubstance,
    cloudAvailable: function () { return !cloudOff; } };
})(typeof window !== 'undefined' ? window : globalThis);
