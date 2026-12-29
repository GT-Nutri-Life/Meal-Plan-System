/*
 * A stand-in for @supabase/supabase-js, injected into the page before any of
 * its own scripts run.
 *
 * The suites need to exercise the sign-in gate, the clinical record and the
 * cloud mirror without touching the practice's live Supabase project — and
 * without CI depending on a third-party service being up. This reproduces the
 * slice of the API that assets/gt-auth.js and assets/gt-context.js actually
 * use, including the detail that signInWithPassword reports failure by
 * *returning* an error rather than throwing.
 *
 * Set window.__SIGNED_IN__ before this loads to choose the starting state.
 */
window.__GT_DB__ = window.__GT_DB__ || {};
window.__SIGNED_IN__ = window.__SIGNED_IN__ || false;

window.GT_TEST_CREDENTIALS = {
  allowed:  { email: 'gayathrithakshila1997@gmail.com', password: 'correct-horse' },
  // A real Supabase account that is not on the app's allow-list.
  offList:  { email: 'stranger@example.com',            password: 'correct-horse' }
};

/*
 * A tiny stand-in for PostgREST.
 *
 * The original stub held one row per table, which was all the shared clinical
 * record ever needed. The client library needs more than that — it lists,
 * filters, orders and updates many rows — so this is a small in-memory table
 * with just the operators that assets/gt-context.js actually calls.
 *
 * window.__GT_DB__[table] still exposes the most recently written row, because
 * the existing suites assert against it directly.
 */
window.__GT_ROWS__ = window.__GT_ROWS__ || {};

window.__GT_MISSING_TABLES__ = window.__GT_MISSING_TABLES__ || [];

function query(table) {
  var rows = (window.__GT_ROWS__[table] = window.__GT_ROWS__[table] || []);
  var absent = window.__GT_MISSING_TABLES__.indexOf(table) !== -1;
  var filters = [];
  var pending = null;         // the row(s) an upsert/update just produced
  var orderBy = null, limit = null;

  function matches(row) {
    return filters.every(function (f) {
      var v = row[f.col];
      if (f.op === 'eq') return String(v) === String(f.val);
      if (f.op === 'ilike') return String(v || '').toLowerCase() === String(f.val || '').toLowerCase();
      return true;
    });
  }

  function result() {
    if (absent) {
      return { data: null, error: { code: 'PGRST205',
        message: "Could not find the table 'public." + table + "' in the schema cache" } };
    }
    if (api._error) return { data: null, error: api._error };
    if (pending) return { data: pending, error: null };
    var out = rows.filter(matches);
    if (orderBy) {
      out = out.slice().sort(function (a, b) {
        var x = a[orderBy.field], y = b[orderBy.field];
        return orderBy.asc ? (x > y ? 1 : x < y ? -1 : 0) : (x < y ? 1 : x > y ? -1 : 0);
      });
    }
    if (limit !== null) out = out.slice(0, limit);
    return { data: out, error: null };
  }

  var api = {
    /*
     * Insert, and reject a duplicate the way the real index does.
     *
     * The client library used to save with upsert, and this stub happily
     * accepted the onConflict target it passed — so the suites went green
     * while every save against the real database failed, because the unique
     * index is on lower(btrim(name)) and Postgres will not match a column
     * list to an expression index. Modelling the rejection here is what stops
     * that class of bug passing tests again.
     */
    insert: function (row) {
      if (absent) { pending = null; return api; }
      /* The index being modelled is gt_clients_user_name_key, so only that
         table has it. Applied to every table it rejected the second row of
         anything keyed on something other than a name — an append-only
         history, for one, where every insert after the first came back as a
         duplicate. */
      var clash = table !== 'gt_clients' ? null : rows.filter(function (r) {
        return String(r.user_id) === String(row.user_id) &&
               String(r.name || '').trim().toLowerCase() ===
               String(row.name || '').trim().toLowerCase();
      })[0];
      if (clash) {
        pending = null;
        api._error = { code: '23505',
          message: 'duplicate key value violates unique constraint "gt_clients_user_name_key"' };
        return api;
      }
      var saved = Object.assign({ id: 'row-' + (rows.length + 1), archived: false,
                                  /* Both, because an append-only table orders
                                     and displays by created_at and the real
                                     column has a default. */
                                  created_at: new Date().toISOString(),
                                  updated_at: new Date().toISOString() }, row);
      rows.push(saved);
      window.__GT_DB__[table] = saved;
      pending = saved;
      return api;
    },

    upsert: function (row, opts) {
      if (absent) { pending = null; return api; }
      var target = opts && opts.onConflict ? String(opts.onConflict) : '';

      // gt_clients is unique on lower(btrim(name)), an expression index.
      // Postgres cannot match a column list against one and rejects the
      // statement outright, so naming `name` as a conflict target must fail
      // here too — otherwise the suites would once again pass while every
      // real save errored.
      if (table === 'gt_clients' && /\bname\b/.test(target)) {
        pending = null;
        api._error = { code: '42P10',
          message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification' };
        return api;
      }

      var key = target ? target.split(',') : ['id'];
      var existing = rows.filter(function (r) {
        return key.every(function (k) {
          return String(r[k] || '').toLowerCase() === String(row[k] || '').toLowerCase();
        });
      })[0];
      var saved;
      if (existing) {
        Object.keys(row).forEach(function (k) { existing[k] = row[k]; });
        existing.updated_at = new Date().toISOString();
        saved = existing;
      } else {
        saved = Object.assign({ id: 'row-' + (rows.length + 1), archived: false,
                                updated_at: new Date().toISOString() }, row);
        rows.push(saved);
      }
      window.__GT_DB__[table] = saved;
      pending = saved;
      return api;
    },
    update: function (patch) {
      pending = null;
      api._patch = patch;
      return api;
    },
    delete: function () { api._delete = true; return api; },
    select: function () { return api; },
    eq: function (col, val) {
      filters.push({ op: 'eq', col: col, val: val });
      if (api._delete) {
        for (var i = rows.length - 1; i >= 0; i--) if (matches(rows[i])) rows.splice(i, 1);
        if (window.__GT_DB__[table] && !rows.length) delete window.__GT_DB__[table];
      } else if (api._patch) {
        rows.filter(matches).forEach(function (r) {
          Object.keys(api._patch).forEach(function (k) { r[k] = api._patch[k]; });
          r.updated_at = new Date().toISOString();
          window.__GT_DB__[table] = r;
          pending = r;
        });
      }
      return api;
    },
    ilike: function (col, val) { filters.push({ op: 'ilike', col: col, val: val }); return api; },
    order: function (field, opts) {
      orderBy = { field: field, asc: !!(opts && opts.ascending) };
      return api;
    },
    limit: function (n) { limit = n; return api; },
    maybeSingle: async function () {
      var r = result();
      /* The error has to survive. This used to return `error: null` whatever
         happened, so a query that failed was indistinguishable from one that
         matched nothing — which is the one distinction a caller deciding
         whether a table exists actually needs. */
      if (r.error) return { data: null, error: r.error };
      var d = Array.isArray(r.data) ? (r.data[0] || null) : r.data;
      return { data: d, error: null };
    },
    // Awaiting the builder itself resolves the query, the way PostgREST does.
    then: function (resolve, reject) { return Promise.resolve(result()).then(resolve, reject); }
  };
  return api;
}

var GT_SUPABASE_STUB = {
  createClient: function () {
    var cbs = [];
    var user = { id: 'u-test-0001', email: window.GT_TEST_CREDENTIALS.allowed.email };

    function session() { return window.__SIGNED_IN__ ? { user: user } : null; }
    function fire(evt) { cbs.forEach(function (f) { try { f(evt, session()); } catch (e) {} }); }

    return {
      auth: {
        getSession: async function () { return { data: { session: session() } }; },
        getUser: async function () {
          return { data: { user: window.__SIGNED_IN__ ? user : null } };
        },
        onAuthStateChange: function (cb) { cbs.push(cb); return { data: { subscription: {} } }; },

        signInWithPassword: async function (creds) {
          var C = window.GT_TEST_CREDENTIALS;
          if (creds.email === C.offList.email && creds.password === C.offList.password) {
            user = { id: 'u-stranger', email: C.offList.email };
            window.__SIGNED_IN__ = true;
            fire('SIGNED_IN');
            return { data: { user: user }, error: null };
          }
          if (creds.email !== C.allowed.email || creds.password !== C.allowed.password) {
            return { data: {}, error: { code: 'invalid_credentials', status: 400 } };
          }
          user = { id: 'u-test-0001', email: C.allowed.email };
          window.__SIGNED_IN__ = true;
          fire('SIGNED_IN');
          return { data: { user: user }, error: null };
        },

        signOut: async function () {
          window.__SIGNED_IN__ = false;
          fire('SIGNED_OUT');
          return { error: null };
        },

        updateUser: async function () { return { data: {}, error: null }; }
      },

      from: function (table) { return query(table); }
    };
  }
};

/*
 * Pinned, not merely assigned.
 *
 * The pages that gate on sign-in load the real supabase-js from a CDN. In a
 * sandbox with that CDN blocked the script never arrives and a plain
 * assignment survives, which is why this went unnoticed here. On CI the
 * script loads, `window.supabase = ...` from the UMD bundle replaces the
 * stub, the page builds a real client against the real project, finds no
 * session, and leaves its sign-in overlay covering everything — so every
 * click in the suite times out against an intercepted pointer, while any
 * check driven through evaluate() carries on passing and hides it.
 *
 * The setter ignores the real library rather than throwing, because a UMD
 * bundle assigning to a read-only global in strict mode would take the page
 * down with it.
 */
Object.defineProperty(window, 'supabase', {
  configurable: false,
  enumerable: true,
  get: function () { return GT_SUPABASE_STUB; },
  set: function () { /* the real library must not displace the stub */ }
});
