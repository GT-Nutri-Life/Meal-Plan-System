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

  /*
   * The sign-in overlay covers the whole page until the stubbed session
   * resolves, and until it goes nothing on the page can be clicked. How long
   * that takes depends on the machine — a fixed wait passed here and timed
   * out on CI, with the overlay still intercepting the pointer — so wait for
   * the condition itself.
   */
  const ready = (page) => page.waitForFunction(() => {
    const o = document.getElementById('authOverlay');
    const gone = !o || getComputedStyle(o).display === 'none';
    return gone && !!(window.GTDraft && window.GTDraft.current);
  }, null, { timeout: 20000 });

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
      'Forget saved leaves no current draft in this browser');
    ok((await page.evaluate(() => JSON.parse(
         localStorage.getItem('gt-draft-history:dietary-nutrition-assessment') || '[]').length)) > 0,
      'but keeps the history, so clearing is itself recoverable');
    ok(await page.evaluate(() => document.getElementById('pName').value) === '',
      'and blanks the form');

    /* Clearing used to run before the form was blanked, and the input events
       that blanking fires wrote an empty draft straight back. */
    await page.waitForTimeout(1200);
    ok(await page.evaluate((k) => !localStorage.getItem(k), KEY),
      'and nothing writes an empty one back a moment later');
    await ctx.close();
  }

  /* ======================================================================
   * Losing work, and getting it back.
   *
   * Keeping the last state is not enough on its own. The way it goes wrong
   * is that the page is refreshed, comes up with less than it went away
   * with for any reason at all, and the autosave faithfully writes that
   * over an hour of work. These are the checks that this cannot happen
   * quietly, and that when it happens anyway there is a way back.
   * ====================================================================== */

  /* ---- an empty page does not overwrite a filled draft ---- */
  {
    const { ctx, page, errs } = await open();
    await fill(page);
    await page.waitForTimeout(1200);
    const before = await page.evaluate(() => window.GTDraft.current.currentSubstance());
    ok(before >= 6, `an assessment is entered (${before} entries)`);

    /* Exactly what a failed restore looks like: the form is blanked by the
       page rather than by a person, and the autosave fires. */
    const seen = await page.evaluate(async () => {
      const out = [];
      window.GTDraft.current.onSave((env, why, extra) => out.push({ why, had: extra && extra.had }));
      ['pName', 'pId', 'energyReq', 'notes'].forEach((id) => {
        const el = document.getElementById(id);
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      document.querySelectorAll('.exch').forEach((el) => {
        el.value = '0';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await new Promise((res) => setTimeout(res, 900));
      return out;
    });
    ok(seen.some((e) => e.why === 'blocked'),
      `the save is refused, not written (${seen.map((e) => e.why).join() || 'nothing happened'})`);
    ok(!seen.some((e) => e.why === 'saved'), 'and no save goes through behind it');

    const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), KEY);
    ok(stored && stored.substance === before,
      `what is stored is untouched (${stored && stored.substance} of ${before})`);
    ok(/not saved/i.test(await page.evaluate(() =>
      (document.getElementById('draftState') || {}).textContent)),
      'and the page says so, because a blank form looks exactly like loss');

    /* The screen is blank, the draft is not. Undo is what the clinician
       reaches for, and it has to put the work back on screen. */
    const back = await page.evaluate(async () => {
      const ok2 = await window.GTDraft.current.undo();
      return { ok: ok2, name: document.getElementById('pName').value,
               exch: [...document.querySelectorAll('.exch')].slice(0, 3).map((e) => e.value).join() };
    });
    ok(back.ok && back.name === 'Mrs. K. Perera', `Undo puts it back on screen (${back.name})`);
    ok(back.exch === '2,3,4', `exchange table included (${back.exch})`);
    ok(errs.length === 0, `nothing throws${errs.length ? ' -> ' + errs[0] : ''}`);
    await ctx.close();
  }

  /* ---- but the guard must never fight the clinician ---- */
  {
    const { ctx, page } = await open();
    /* Real keystrokes, so the events carry isTrusted the way a person's do. */
    await page.fill('#pName', 'Mr. S. Fernando');
    await page.fill('#pId', 'BHT-2');
    await page.fill('#energyReq', '1800');
    await page.locator('.exch').first().fill('5');
    await page.waitForTimeout(1200);
    const typed = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), KEY);
    ok(typed && typed.state.fields.pName === 'Mr. S. Fernando', 'typing saves normally');

    /* A clinician emptying their own form is an edit, not a collapse. */
    await page.fill('#pName', '');
    await page.fill('#pId', '');
    await page.fill('#energyReq', '');
    await page.locator('.exch').first().fill('0');
    await page.waitForTimeout(1200);
    const emptied = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), KEY);
    ok(emptied && emptied.state.fields.pName === '',
      'and a person clearing their own fields is saved, not refused');
    await ctx.close();
  }

  /* ---- history ---- */
  {
    const { ctx, page } = await open();
    await page.fill('#pName', 'First');
    await page.waitForTimeout(900);
    await page.fill('#pName', 'Second');
    await page.waitForTimeout(900);
    await page.fill('#energyReq', '1600');
    await page.waitForTimeout(1200);

    const revs = await page.evaluate(() => window.GTDraft.current.revisions());
    ok(revs.length >= 2, `every version is kept (${revs.length})`);
    ok(revs.every((r) => r.at && r.state), 'each carries its time and its state');
    ok((Date.parse(revs[0].at) || 0) >= (Date.parse(revs[revs.length - 1].at) || 0),
      'newest first');

    const older = revs[revs.length - 1];
    const done = await page.evaluate((id) => window.GTDraft.current.restoreRevision(id), older.id);
    ok(done, 'an older version can be restored');
    const after = await page.evaluate(() => window.GTDraft.current.revisions());
    ok(after.length > revs.length,
      'and what was on screen before it is kept too, so restoring is undoable');
    await ctx.close();
  }

  /* ---- the last edit reaches the account, not the last pause ---- */
  {
    const { ctx, page } = await open();
    await page.fill('#pName', 'Ms. A. Silva');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(400);
    const row = await page.evaluate(() => {
      const rows = (window.__GT_ROWS__ || {}).gt_tool_drafts || [];
      return rows.length ? rows[0].state.state.fields.pName : null;
    });
    ok(row === 'Ms. A. Silva',
      `hiding the tab flushes the last edit to the account at once (${row})`);
    await ctx.close();
  }

  /* ---- the meal plan generator, same layer ---- */
  for (const [name, url, key] of [
    ['mpg', '/apps/meal-plan-generator/index.html', 'gt-draft:meal-plan-generator'],
    ['mpg-main', '/apps/meal-plan-generator/main.html', 'gt-draft:meal-plan-generator-main']
  ]) {
    const ctx = await newIsolated({ signedIn: true });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message).split('\n')[0]));
    await page.goto(B + url, { waitUntil: 'load' });
    await ready(page);

    ok(await page.evaluate(() => !!(window.GTDraft && window.GTDraft.current)),
      `${name}: the plan registers with the draft layer`);

    /* Most of this form is on later steps of the wizard and not visible. */
    await page.evaluate(() => {
      const set = (i, v) => {
        const e = document.getElementById(i);
        if (!e) return;
        e.value = v;
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
      };
      set('patientName', 'Mr. S. Fernando');
      set('patientHeight', '172'); set('patientWeight', '81');
      set('calorieTarget', '1700'); set('breakfastA', 'Oats 1/2 cup + milk');
    });
    await page.waitForTimeout(1400);
    const saved = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), key);
    ok(saved && saved.state.patient.name === 'Mr. S. Fernando',
      `${name}: the plan is saved as it is typed`);

    await page.reload({ waitUntil: 'load' });
    await ready(page);
    /* And wait for the restore itself to land, in full: the guard turns on
       how much is already stored, which is not seeded until the draft has
       been read back. "Above zero" is not enough — it goes true partway
       through, and the guard then measures the blanking against a draft
       that is itself still filling in. Wait for everything that was saved. */
    await page.waitForFunction(
      (want) => window.GTDraft.current.currentSubstance() >= want,
      saved.substance, { timeout: 20000 });
    const back = await page.evaluate(() => ({
      name: document.getElementById('patientName').value,
      cal: document.getElementById('calorieTarget').value,
      meal: (document.getElementById('breakfastA') || {}).value
    }));
    ok(back.name === 'Mr. S. Fernando' && back.meal === 'Oats 1/2 cup + milk',
      `${name}: and comes back after a refresh`);
    /* calculateBMI() rewrites calorieTarget whenever height or weight is
       set, so a restore that did not put the prescription back last
       returned a computed number in place of the clinician's. */
    ok(back.cal === '1700',
      `${name}: with the prescribed energy, not a recomputed one (${back.cal})`);

    const guard = await page.evaluate(async () => {
      const out = [];
      window.GTDraft.current.onSave((env, why, extra) => out.push({ why, had: extra && extra.had }));

      /*
       * Let the restore finish saving before touching anything. Its own
       * write lands a moment after the fields are populated, and reading
       * the first event that arrives after this point caught that one
       * instead of the blanking's — the check then reported "saved" and
       * failed, on alternating pages, having never observed the thing it
       * is about. Wait for quiet, then start listening properly.
       */
      let seen = -1;
      while (seen !== out.length) {
        seen = out.length;
        await new Promise((res) => setTimeout(res, 700));
      }
      out.length = 0;

      ['patientName', 'patientHeight', 'patientWeight', 'calorieTarget', 'breakfastA']
        .forEach((i) => {
          const e = document.getElementById(i);
          if (!e) return;
          e.value = '';
          e.dispatchEvent(new Event('input', { bubbles: true }));
        });
      /* The save is debounced, so wait for it to actually happen rather than
         for a plausible number of milliseconds: under the full suite the
         fixed wait expired before the debounce fired and the check failed
         having observed nothing at all. */
      const until = Date.now() + 10000;
      while (!out.length && Date.now() < until) {
        await new Promise((res) => setTimeout(res, 50));
      }
      return out;
    });
    ok(guard.some((e) => e.why === 'blocked'),
      `${name}: a page that comes back blank does not overwrite the plan` +
      ` (saw: ${guard.map((e) => e.why + (e.had != null ? '/had ' + e.had : '')).join(', ') || 'nothing'})`);
    ok(await page.evaluate(async () => {
      await window.GTDraft.current.undo();
      return document.getElementById('patientName').value;
    }) === 'Mr. S. Fernando', `${name}: and Undo puts it back`);
    ok(errs.length === 0, `${name}: nothing throws${errs.length ? ' -> ' + errs[0] : ''}`);
    await ctx.close();
  }

  /* ======================================================================
   * Choosing which version to go back to.
   *
   * A list of timestamps is not a choice anyone can make. The dialog has to
   * say what restoring a version would actually do to the plan on screen,
   * including the part that loses something, before it is committed to.
   * ====================================================================== */
  {
    const ctx = await newIsolated({ signedIn: true });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e.message).split('\n')[0]));
    await page.goto(B + '/apps/meal-plan-generator/index.html', { waitUntil: 'load' });
    await ready(page);

    const set = (id, v) => page.evaluate(([i, x]) => {
      const el = document.getElementById(i);
      if (!el) return;
      el.value = x;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, [id, v]);

    /* Three versions, spaced so they do not coalesce into one. */
    await set('patientName', 'Mr. S. Fernando');
    await page.waitForTimeout(1300);
    await set('patientHeight', '172');
    await set('patientWeight', '81');
    await set('calorieTarget', '1700');
    await page.waitForTimeout(1300);
    await set('breakfastA', 'Oats 1/2 cup + milk 200ml');
    await page.waitForTimeout(1400);

    const dlg = '#draftHistory';
    ok(await page.evaluate((d) => document.querySelector(d).classList.contains('hidden'), dlg),
      'the dialog starts closed');

    await page.click('#btnHistory');
    await page.waitForTimeout(700);

    /* It was first built inside the sign-in overlay, which is display:none
       once someone is signed in — open, correct, and invisible. */
    const box = await page.locator('#btnHistoryRestore').boundingBox();
    ok(box && box.width > 0 && box.height > 0,
      `the dialog is actually on screen (${box ? Math.round(box.width) + 'x' + Math.round(box.height) : 'not rendered'})`);

    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('#draftHistoryList button')].map((b) => b.textContent));
    ok(rows.length >= 2, `it lists the versions (${rows.length})`);
    ok(rows.every((t) => /\d\d:\d\d:\d\d/.test(t)),
      'each with its time to the second, so versions a moment apart can be told apart');
    ok(!rows.some((t) => /pagehide|visibilitychange|restored-revision/.test(t)),
      `and in words, not internal event names (${rows[rows.length - 1].replace(/\s+/g, ' ').trim()})`);

    ok(await page.evaluate(() => document.getElementById('btnHistoryRestore').disabled),
      'nothing can be restored until a version is picked');

    /* Pick the oldest: it holds least, so restoring it takes things away. */
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#draftHistoryList button')];
      b[b.length - 1].click();
    });
    await page.waitForTimeout(400);

    ok(!(await page.evaluate(() => document.getElementById('btnHistoryRestore').disabled)),
      'picking one enables Restore');
    const detail = await page.evaluate(() =>
      document.getElementById('draftHistoryDetail').textContent);
    ok(/Clear what is on screen now/.test(detail),
      'and the dialog says plainly what would be cleared');
    ok(/Calorie target/.test(detail) && /1700/.test(detail),
      'naming the fields and their values, so it is not restored blind');
    ok(/fields? differ/.test(await page.evaluate(() =>
      document.getElementById('draftHistoryHint').textContent)), 'with a count of the differences');

    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    ok(await page.evaluate((d) => document.querySelector(d).classList.contains('hidden'), dlg),
      'Escape closes it');

    /* And the restore does what the dialog promised. */
    await page.click('#btnHistory');
    await page.waitForTimeout(700);
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#draftHistoryList button')];
      b[b.length - 1].click();
    });
    await page.waitForTimeout(300);
    await page.click('#btnHistoryRestore');
    await page.waitForTimeout(900);
    const after = await page.evaluate(() => ({
      closed: document.getElementById('draftHistory').classList.contains('hidden'),
      cal: document.getElementById('calorieTarget').value,
      meal: (document.getElementById('breakfastA') || {}).value
    }));
    ok(after.closed, 'restoring closes the dialog');
    ok(after.cal === '' && after.meal === '',
      'and clears exactly what it said it would');

    /* Nothing is lost by going back: the state before the restore is itself
       a version now. */
    const regained = await page.evaluate(async () => {
      const all = await window.GTDraft.current.revisions();
      return all.some((r) => r.state && r.state.mealPlan &&
        String(r.state.mealPlan.calorieTarget) === '1700');
    });
    ok(regained, 'what was on screen before the restore is still in the history');
    ok(errs.length === 0, `nothing throws${errs.length ? ' -> ' + errs[0] : ''}`);
    await ctx.close();
  }

  return r;
};