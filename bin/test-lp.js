#!/usr/bin/env node
// Runs site/assets/lp.js in Node against a tiny stand-in page and checks the links it writes:  node bin/test-lp.js
// No dependencies. Covers: which tags a signup link carries, and that tags survive moving to another landing page.
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const code = fs.readFileSync(path.join(__dirname, '..', 'site', 'assets', 'lp.js'), 'utf8');

function anchor(attrs) {
  const a = { attrs: Object.assign({}, attrs), hidden: false, target: '', rel: '',
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener() {} };
  Object.defineProperty(a, 'href', { get() { return a.attrs.href; }, set(v) { a.attrs.href = String(v); } });
  return a;
}

// Selectors lp.js may use on anchors: [attr], [attr="v"], a[attr^="v"], a, optionally after a single ancestor class.
function matches(a, sel) {
  sel = sel.trim().replace(/^\.[\w-]+\s+/, '');
  const m = sel.match(/^(a)?(?:\[([\w-]+)(?:(\^?=)"([^"]*)")?\])?$/);
  if (!m || (!m[1] && !m[2])) return false;
  if (!m[2]) return true;
  const v = a.getAttribute(m[2]);
  if (v === null) return false;
  if (!m[3]) return true;
  return m[3] === '=' ? v === m[4] : v.startsWith(m[4]);
}

function run(page, search) {
  const anchors = [
    anchor({ 'data-cta': 'signup', 'data-where': 'hero', href: 'https://apihub.co.il/register' }),
    ...['sites', 'reels', 'dubbing', 'avatar'].map(s => anchor({ href: `../${s}/` })),
    anchor({ href: 'https://apihub.co.il/pricing' }),
    anchor({ href: '#main' }),
    anchor({ href: '../reels/?utm_campaign=keep' }),
  ];
  const document = {
    body: { getAttribute: k => (k === 'data-page' ? page : null) },
    documentElement: { classList: { add() {} } },
    head: { appendChild() {} },
    querySelector: () => null,
    querySelectorAll: sel => sel.split(',').some(s => /^\.?[\w-]*\s*a?\[|^a$|\s+a$/.test(s.trim()))
      ? anchors.filter(a => sel.split(',').some(s => matches(a, s))) : [],
  };
  const window = { LP_CONFIG: { signupUrl: 'https://apihub.co.il/register' }, matchMedia: () => ({ matches: true }), addEventListener() {} };
  vm.runInNewContext(code, { window, document, location: { search }, URL, URLSearchParams, setTimeout, console });
  const signup = new URL(anchors[0].href);
  const links = anchors.slice(1, 5).map(a => a.getAttribute('href'));
  return { q: Object.fromEntries(signup.searchParams), links, pricing: anchors[5].getAttribute('href'), hash: anchors[6].getAttribute('href'), preset: anchors[7].getAttribute('href') };
}

let failed = 0;
function check(name, fn) {
  try { fn(); console.log('✓ ' + name); } catch (e) { failed++; console.log('✗ ' + name + '\n   ' + e.message.split('\n').join('\n   ')); }
}
const LP = { lp: 'social', lp_cta: 'hero' };

// AC1: the signup link keeps the visitor's real source and invents one only when nothing came with the visit.
check('no tags: utm_source=lp, utm_medium=landing, utm_campaign=<page>', () =>
  assert.deepStrictEqual(run('social', '').q, { utm_source: 'lp', utm_medium: 'landing', utm_campaign: 'social', ...LP }));
for (const id of ['fbclid', 'gclid', 'ttclid'])
  check(`only ${id}: passes it and adds no utm_*`, () =>
    assert.deepStrictEqual(run('social', `?${id}=X1`).q, { [id]: 'X1', ...LP }));
check('ad tags: the four arrive unchanged, nothing added over them', () =>
  assert.deepStrictEqual(run('social', '?utm_source=fb&utm_medium=a&utm_campaign=c&utm_content=d').q,
    { utm_source: 'fb', utm_medium: 'a', utm_campaign: 'c', utm_content: 'd', ...LP }));
check('ad tags + fbclid: both pass, nothing added', () =>
  assert.deepStrictEqual(run('social', '?utm_source=fb&utm_campaign=c&fbclid=X1').q,
    { utm_source: 'fb', utm_campaign: 'c', fbclid: 'X1', ...LP }));
check('a source without a campaign still gets the page as campaign (unchanged)', () =>
  assert.deepStrictEqual(run('social', '?utm_source=newsletter').q, { utm_source: 'newsletter', utm_campaign: 'social', ...LP }));
check('a parameter outside the list does not pass', () =>
  assert.strictEqual(run('social', '?foo=1').q.foo, undefined));

// AC2: links to the other landing pages carry the tags the visitor arrived with.
check('arrived with tags: every page link carries them', () =>
  assert.deepStrictEqual(run('social', '?utm_source=fb&utm_campaign=c&fbclid=X1').links,
    ['sites', 'reels', 'dubbing', 'avatar'].map(s => `../${s}/?utm_source=fb&utm_campaign=c&fbclid=X1`)));
check('arrived bare: page links stay bare', () =>
  assert.deepStrictEqual(run('social', '').links, ['../sites/', '../reels/', '../dubbing/', '../avatar/']));
check('only listed parameters are carried', () =>
  assert.deepStrictEqual(run('social', '?gclid=G&foo=1').links, ['sites', 'reels', 'dubbing', 'avatar'].map(s => `../${s}/?gclid=G`)));
check('a parameter already in a page link is kept, the rest are added', () =>
  assert.strictEqual(run('social', '?utm_source=fb&utm_campaign=c').preset, '../reels/?utm_campaign=keep&utm_source=fb'));
check('other links are untouched', () => {
  const r = run('social', '?utm_source=fb');
  assert.strictEqual(r.pricing, 'https://apihub.co.il/pricing');
  assert.strictEqual(r.hash, '#main');
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
