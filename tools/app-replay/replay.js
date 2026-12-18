#!/usr/bin/env node
// App Replay: plays a web app like a user would, screenshots every screen it
// reaches, and writes a process map (map.json + index.html) of screens and the
// clicks that join them.
//
// Usage: node replay.js <start-url> [--out DIR] [--max-states N] [--depth N]
//                                    [--max-actions N] [--all-origins]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : def;
};
const START = args.find((a) => /^https?:\/\//.test(a));
if (!START) {
  console.error('usage: node replay.js <start-url> [--out DIR] [--max-states N] [--depth N] [--max-actions N]');
  process.exit(1);
}
const OUT = path.resolve(opt('out', 'replay-out'));
const MAX_STATES = +opt('max-states', 40);
const MAX_DEPTH = +opt('depth', 3);
const MAX_ACTIONS = +opt('max-actions', 30);
const ALL_ORIGINS = args.includes('--all-origins');
const ORIGIN = new URL(START).origin;

fs.mkdirSync(path.join(OUT, 'shots'), { recursive: true });

// Runs in the page: list everything a user could click, with a CSS path to it.
function listActions(max) {
  const cssPath = (el) => {
    const parts = [];
    while (el && el.nodeType === 1 && el !== document.documentElement) {
      if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) { parts.unshift('#' + el.id); break; }
      let i = 1, s = el;
      while ((s = s.previousElementSibling)) if (s.tagName === el.tagName) i++;
      parts.unshift(el.tagName.toLowerCase() + ':nth-of-type(' + i + ')');
      el = el.parentElement;
    }
    return parts.join(' > ');
  };
  const sel = 'a[href], button, [role=button], [role=tab], [onclick], input[type=submit], input[type=button], summary, label[for]';
  const seen = new Set();
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none') continue;
    if (el.disabled) continue;
    const href = el.tagName === 'A' ? el.href : null;
    if (href && /^(javascript:void|mailto:|tel:)/.test(href)) continue;
    const label = (el.innerText || el.value || el.getAttribute('aria-label') || el.title || href || el.tagName)
      .trim().replace(/\s+/g, ' ').slice(0, 60);
    const key = href ? 'href:' + href.split('#')[0] + (href.includes('#') ? '#' + href.split('#')[1] : '') : 'el:' + label + el.tagName;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label, href, tag: el.tagName.toLowerCase(), selector: cssPath(el) });
    if (out.length >= max) break;
  }
  return out;
}

// Runs in the page: a fingerprint of what the user sees, ignoring timers/clocks.
function fingerprint() {
  const open = [...document.querySelectorAll('dialog[open], details[open], [aria-expanded=true], .open, .active, .show')]
    .map((e) => e.tagName + (e.id || '')).join('|');
  const lines = (document.body ? document.body.innerText : '').split('\n')
    .map((l) => l.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()).filter(Boolean);
  return { url: location.href.split('#')[0], lines: [...new Set(lines)].slice(0, 2000), open };
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const states = []; // {id, url, title, depth, shot, actions, errors, via}
  const edges = []; // {from, to, label, kind}
  const prints = []; // {id, url, lines:Set, open}
  // Same screen = same address and at least 85% of the visible lines shared, so
  // rotating quotes, clocks and counters don't count as a new screen.
  const SAME = 0.85;
  const similar = (a, b) => {
    if (a.url !== b.url || a.open !== b.open) return false;
    let both = 0;
    for (const l of a.lines) if (b.lines.has(l)) both++;
    const union = a.lines.size + b.lines.size - both;
    return union === 0 || both / union >= SAME;
  };
  const queue = [];
  const log = (...m) => console.log(...m);

  async function settle(page) {
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
  }

  // Open a fresh page and replay the clicks that lead to a state.
  async function reach(steps) {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('JS error: ' + e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text().slice(0, 200)));
    page.on('response', (r) => r.status() >= 400 && errors.push('HTTP ' + r.status() + ' ' + r.url()));
    page.on('response', (r) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) page._docStatus = r.status(); });
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    await page.goto(steps[0], { waitUntil: 'domcontentloaded', timeout: 30000 });
    await settle(page);
    for (const sel of steps.slice(1)) {
      await page.click(sel, { timeout: 5000 });
      await settle(page);
    }
    return { page, errors };
  }

  async function record(page, errors, depth, via) {
    const f = await page.evaluate(fingerprint);
    f.lines = new Set(f.lines);
    const match = prints.find((p) => similar(p, f));
    if (match) return { id: match.id, isNew: false };
    const id = 's' + states.length;
    prints.push({ ...f, id });
    const shot = 'shots/' + id + '.png';
    await page.screenshot({ path: path.join(OUT, shot), fullPage: false });
    const actions = await page.evaluate(listActions, MAX_ACTIONS);
    const all = [...new Set(errors)];
    const blocked = all.filter((e) => /ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY/.test(e));
    const st = { id, url: page.url(), title: await page.title(), depth, shot, actions,
      status: page._docStatus || null, errors: all.filter((e) => !blocked.includes(e)), blocked, via };
    states.push(st);
    log(`[${id}] depth ${depth}  ${st.title || '(no title)'}  ${st.url}  — ${actions.length} actions, ${st.errors.length} problems`);
    return { id, isNew: true, st };
  }

  // Start screen.
  {
    const { page, errors } = await reach([START]);
    const r = await record(page, errors, 0, null);
    queue.push({ id: r.id, steps: [START] });
    await page.close();
  }

  while (queue.length && states.length < MAX_STATES) {
    const cur = queue.shift();
    const st = states.find((s) => s.id === cur.id);
    if (st.depth >= MAX_DEPTH) continue;
    const ordered = [...st.actions.filter((a) => a.href && !a.href.includes('#')), ...st.actions.filter((a) => !a.href || a.href.includes('#'))];
    for (const a of ordered) {
      if (states.length >= MAX_STATES) break;
      const external = a.href && !a.href.startsWith(ORIGIN);
      if (external && !ALL_ORIGINS) {
        edges.push({ from: st.id, to: null, label: a.label, kind: 'external', href: a.href });
        continue;
      }
      let page, errors;
      try {
        // A plain link is a new start point; anything else is replayed by clicking.
        const steps = a.href && !a.href.includes('#') ? [a.href] : [...cur.steps, a.selector];
        ({ page, errors } = await reach(steps));
        const r = await record(page, errors, st.depth + 1, { from: st.id, label: a.label });
        if (r.id !== st.id) edges.push({ from: st.id, to: r.id, label: a.label, kind: a.href ? 'link' : 'click' });
        if (r.isNew) queue.push({ id: r.id, steps: page.url() === steps[0] || steps.length > 1 ? steps : [page.url()] });
      } catch (e) {
        edges.push({ from: st.id, to: null, label: a.label, kind: 'broken', error: e.message.split('\n')[0] });
        log(`   ✗ "${a.label}" failed: ${e.message.split('\n')[0]}`);
      } finally {
        if (page) await page.close().catch(() => {});
      }
    }
  }

  await browser.close();
  const map = { start: START, made: new Date().toISOString(), states, edges };
  fs.writeFileSync(path.join(OUT, 'map.json'), JSON.stringify(map, null, 2));
  const tpl = fs.readFileSync(path.join(__dirname, 'map-template.html'), 'utf8');
  fs.writeFileSync(path.join(OUT, 'index.html'), tpl.replace('/*MAP*/null', JSON.stringify(map).replace(/</g, '\\u003c')));
  const broken = edges.filter((e) => e.kind === 'broken').length;
  const probs = states.reduce((n, s) => n + s.errors.length, 0);
  const bad = states.filter((s) => s.status >= 400).length;
  log(`\nDone: ${states.length} screens, ${edges.filter((e) => e.to).length} working moves, ${broken} broken clicks, ${bad} error-code screens, ${probs} page problems.`);
  log(`Map: ${path.join(OUT, 'index.html')}`);
})();
