/*
 * Suite 9 — "where I left off".
 *
 * The shared clinical record carries a patient between subsystems. It does
 * not, and should not, carry a tool's own working state: the Dietary
 * Nutrition Assessment's exchange table is the substance of that assessment
 * and means nothing to any other tool. So it was kept nowhere at all, and a
 * refresh lost an hour of allocation.
 *
 * assets/gt-draft.js keeps it — in the browser immediately, and under the
 * signed-in account when the table exists. What matters is less that it saves
 * than that it is safe:
 *
 *   - it must restore the exchange table, not just the form fields
 *   - a copy from another machine must never land on top of someone who is
 *     already typing
 *   - it must keep working, silently, when the table has not been created,
 *     when nobody is signed in, and when the project is unreachable
 */
'use strict';

const URL = '/apps/dietary-nutrition-assessment/index.html';
const KEY = 'gt-draft:dietary-nutrition-assessment';

/* The stub signs in as this account; a draft is keyed to it. */
const USER = 'u-test-0001';

const cloudRow = (fields, items, offsetMs) => {
  const at = new Date(Date.now() + (offsetMs || 0)).toISOString();
  return `window.__GT_ROWS__ = { gt_tool_drafts: [{
    user_id: ${JSON.stringify(USER)}, tool: 'dietary-nutrition-assessment',
    state: { v: 1, at: ${JSON.stringify(at)},
             state: { fields: ${JSON.stringify(fields)}, items: ${JSON.stringify(items || [])} } },
    updated_at: ${JSON.stringify(at)} }] };`;
};

module.exports = async function run({ newIsolated, B, reporter }) {
  const r = reporter('WHERE I LEFT OFF');
  const { ok } = r;

  /** A page with the Supabase stub, optionally primed with extra script. */
  async function open(extra, signedIn) {
    const ctx = await newIsolated({ signedIn: signedIn !== false });
    if (extra) await ctx.addInitScript(extra);
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message).split('\n')[0]));
    await page.goto(B + URL, { waitUntil: 'load' });
    await page.waitForTimeout(600);
    return { ctx, page, errs };
  }

  const fill = (page) => page.evaluate(() => {
    const set = (id, v) => {
      const el = document.getElementById(id);
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('pName', 'Mrs. K. Perera');
    set('pId', 'BHT-9912');
    set('energyReq', '1550');
    set('notes', 'Reduce evening rice.');
    /* The exchange table is the part that was being lost. */
    const ex = [...document.querySelectorAll('.exch')];
    ex.slice(0, 3).forEach((el, i) => {
      el.value = String(i + 2);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  /* ---- the page keeps what was entered, and brings it back ---- */
  {
    const { ctx, page, errs } = await open();
    ok(await page.evaluate(() => typeof window.GTDraft === 'object'),
      'the draft layer is on the page');
    ok(await page.evaluate(() => !!(window.GTDraft && window.GTDraft.current)),
      'and the assessment registered with it');

    await fill(page);
    await page.waitForTimeout(1100);

    const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), KEY);
    ok(stored && stored.v === 1, 'typing is written to this browser straight away');
    ok(stored && stored.state.fields.pName === 'Mrs. K. Perera',
      'with the patient block in it');
    ok(stored && Array.isArray(stored.state.items) && stored.state.items.length >= 17,
      `and every row of the exchange table (${stored && stored.state.items.length})`);
    ok(stored && stored.state.items.slice(0, 3).map((i) => i.x).join() === '2,3,4',
      'including the exchanges allocated against them');

    /* The row carries the whole food, because the clinician can rename one
       and edit its macros; restoring numbers alone would misattribute them. */
    const first = stored && stored.state.items[0];
    ok(first && typeof first.name === 'string' && 'cho' in first && 'kcal' in first,
      'each row keeps its name and base values, not only its exchange count');

    await page.waitForTimeout(2400);
    const row = await page.evaluate(() => {
      const rows = (window.__GT_ROWS__ || {}).gt_tool_drafts || [];
      return rows.length ? { tool: rows[0].tool, user: rows[0].user_id } : null;
    });
    ok(row && row.tool === 'dietary-nutrition-assessment' && row.user === 'u-test-0001',
      'and it reaches the account in the database');

    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(900);
    const back = await page.evaluate(() => ({
      name: document.getElementById('pName').value,
      id: document.getElementById('pId').value,
      energy: document.getElementById('energyReq').value,
      notes: document.getElementById('notes').value,
      exch: [...document.querySelectorAll('.exch')].slice(0, 3).map((e) => e.value).join(),
      banner: (document.getElementById('draftState') || {}).textContent
    }));
    ok(back.name === 'Mrs. K. Perera' && back.id === 'BHT-9912',
      'coming back, the patient block is already filled in');
    ok(back.energy === '1550' && back.notes === 'Reduce evening rice.',
      'so is the prescription and the note');
    ok(back.exch === '2,3,4', `and the exchange table (${back.exch})`);
    ok(/Restored/.test(back.banner), `and the page says so (${back.banner})`);
    ok(errs.length === 0, `no JavaScript errors${errs.length ? ' -> ' + errs[0] : ''}`);
    await ctx.close();
  }

  /* ---- a second machine ---- */
  {
    const { ctx, page } = await open(cloudRow({ pName: 'From another machine', energyReq: '1800' }, [], 60000));
    await page.waitForTimeout(1400);
    ok(await page.evaluate(() => document.getElementById('pName').value) === 'From another machine',
      'a newer copy saved by this account elsewhere is restored here');
    ok(/account/.test(await page.evaluate(() =>
      (document.getElementById('draftState') || {}).textContent)),
      'and the page says where it came from');
    await ctx.close();
  }

  /* ---- but never on top of someone who is already working ----
     This is the one that would be a clinical error rather than an
     inconvenience: ten minutes of allocation replaced by a stale copy from a
     machine they walked away from. */
  {
    const { ctx, page } = await open(cloudRow({ pName: 'STALE COPY', energyReq: '9999' }, [], 600000));
    await page.evaluate(() => {
      const el = document.getElementById('pName');
      el.value = 'Typing right now';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForTimeout(2400);
    ok(await page.evaluate(() => document.getElementById('pName').value) === 'Typing right now',
      'a copy that arrives mid-sentence is discarded, not applied');
    await ctx.close();
  }

  /* ---- the table has not been created yet ----
     The page ships before the migration is run, so this is a deployment
     state, not a failure. It has to degrade to the browser silently. */
  {
    const { ctx, page, errs } = await open("window.__GT_MISSING_TABLES__ = ['gt_tool_drafts'];");
    await fill(page);
    await page.waitForTimeout(3400);
    ok(await page.evaluate((k) => !!localStorage.getItem(k), KEY),
      'with no table, this browser still remembers the assessment');
    ok(await page.evaluate(() => window.GTDraft.cloudAvailable() === false),
      'the layer notices the table is absent and stops asking for it');
    ok(/this browser/.test(await page.evaluate(() =>
      (document.getElementById('draftState') || {}).textContent)),
      'and says so, rather than implying the work has followed the account');
    ok(errs.length === 0, `and nothing throws${errs.length ? ' -> ' + errs[0] : ''}`);
    await ctx.close();
  }

  /* ---- signed out ---- */
  {
    const { ctx, page, errs } = await open(null, false);
    await fill(page);
    await page.waitForTimeout(1100);
    ok(await page.evaluate((k) => !!localStorage.getItem(k), KEY),
      'signed out, the assessment is still kept in this browser');
    ok(errs.length === 0, `and nothing throws${errs.length ? ' -> ' + errs[0] : ''}`);
    await ctx.close();
  }

  /* ---- forgetting it ---- */
  {
    const { ctx, page } = await open();
    await fill(page);
    await page.waitForTimeout(1100);
    page.on('dialog', (d) => d.accept());
    await page.click('#btnDraftClear');
    await page.waitForTimeout(1200);
    ok(await page.evaluate((k) => !localStorage.getItem(k), KEY),
      'Forget saved leaves nothing behind in this browser');
    ok(await page.evaluate(() => document.getElementById('pName').value) === '',
      'and blanks the form');

    /* Clearing used to run before the form was blanked, and the input events
       that blanking fires wrote an empty draft straight back. */
    await page.waitForTimeout(1200);
    ok(await page.evaluate((k) => !localStorage.getItem(k), KEY),
      'and nothing writes an empty one back a moment later');
    await ctx.close();
  }

  return r;
};
