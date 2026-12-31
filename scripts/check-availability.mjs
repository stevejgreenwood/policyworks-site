#!/usr/bin/env node
// Checks every listing URL in data/availability.json and records the result.
//
// Usage:
//   node scripts/check-availability.mjs                  check; write the data and report only if results changed
//   node scripts/check-availability.mjs --dry-run        check and print results, write nothing
//   node scripts/check-availability.mjs --probe URL [--channel ID]
//                                                        check one URL with one channel's rules, print JSON, write nothing
//
// Node 20 or later. No npm dependencies in the repo.
//
// Browser fallback: when a plain fetch gets 403, 429 or a bot challenge page
// (Cloudflare, Vercel, DataDome), the URL is rendered in headless Chrome with
// playwright-core (or playwright). Chrome is found from CHROME_PATH, then the
// PATH, then common install paths, then Playwright's own Chromium. If none of
// that is available the result records "browser check unavailable".
// Install for a run outside the repo, for example:
//   npm install --prefix "$TMP/pw" playwright-core
//   NODE_PATH="$TMP/pw/node_modules" node scripts/check-availability.mjs
//
// A listing is verified only when the final status is 200 (or a rendered page
// with no challenge or not-found marker) and every content check passes.
// Blocks are never a pass.
//
// Each failed plain fetch is retried once after a pause. Requests to the same
// URL are shared within one run. The browser renders one page at a time.
//
// The data and report files are written only when something other than the
// timestamps changed (verified, status, httpStatus, reason or method). When they
// are written, lastChecked is updated too.

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data', 'availability.json');
const REPORT_FILE = path.join(ROOT, 'data', 'availability-check-report.json');

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const flagValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] ?? null : undefined;
};
const PROBE_URL = flagValue('--probe');
const PROBE_CHANNEL = flagValue('--channel');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';
const HEADERS = {
  'User-Agent': USER_AGENT,
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-AU,en;q=0.9',
  'Upgrade-Insecure-Requests': '1',
  'Cache-Control': 'no-cache',
};

const TIMEOUT_MS = 20000; // per plain request
const CONCURRENCY = 4; // URLs in flight at once
const HOST_DELAY_MS = 1500; // minimum gap between requests to one host
const RETRY_PAUSE_MS = 5000; // pause before the single plain retry
const MAX_BODY_CHARS = 2_000_000;
const BROWSER_NAV_TIMEOUT_MS = 20000;
const BROWSER_WAIT_MS = 25000; // how long a challenge may take to clear
const NOT_FOUND_TITLE = /\b404\b|Page not found|could not be found/i;

// Written in this order so the file diffs cleanly. Unknown keys follow.
const LISTING_KEY_ORDER = [
  'url',
  'status',
  'manualVerifiedAt',
  'manualSource',
  'checkUrl',
  'verify',
  'mustContain',
  'mustNotContain',
  'titleMustContain',
  'titleMustNotEqual',
  'autoPromote',
  'verified',
  'checkedAt',
  'httpStatus',
  'method',
  'reason',
];

const CHROME_COMMANDS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
const CHROME_PATHS = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errText = (e) =>
  (e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message) || String(e)).slice(0, 300);
const toList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const decodeEntities = (s) =>
  s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// Verified and shown rules. A manual_verified listing shows once it has a date.
const isVerifiedLive = (l) => !!l && l.status === 'live' && l.verified === true;
const isManualShown = (l) => !!l && l.status === 'manual_verified' && typeof l.manualVerifiedAt === 'string' && l.manualVerifiedAt !== '';
const isShown = (l) => isVerifiedLive(l) || isManualShown(l);

// ---------------------------------------------------------------- host pacing

const nextSlot = new Map();

async function gate(url) {
  const host = new URL(url).host;
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, at + HOST_DELAY_MS);
  if (at > now) await sleep(at - now);
}

// ---------------------------------------------------------------- plain fetching

async function doFetch(url) {
  try {
    const res = await fetch(url, {
      headers: HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let body = await res.text();
    if (body.length > MAX_BODY_CHARS) body = body.slice(0, MAX_BODY_CHARS);
    return {
      status: res.status,
      body,
      finalUrl: res.url || url,
      cfMitigated: res.headers.get('cf-mitigated') === 'challenge',
      error: null,
    };
  } catch (e) {
    return { status: null, body: '', finalUrl: url, cfMitigated: false, error: errText(e) };
  }
}

// Markers that mean a bot challenge page rather than the listing (plain HTML).
const CHALLENGE_MARKERS = [
  { re: /Just a moment\.\.\./, vendor: 'Cloudflare' },
  { re: /Vercel Security Checkpoint/, vendor: 'Vercel' },
];

function challengeVendor(raw) {
  if (raw.error) return null;
  if (raw.cfMitigated) return 'Cloudflare';
  if (raw.status !== 200 && raw.status !== null && /challenges\.cloudflare\.com|cf-chl/.test(raw.body)) {
    return 'Cloudflare';
  }
  if (raw.status !== 200 && /captcha-delivery\.com|datadome/i.test(raw.body)) return 'DataDome';
  for (const { re, vendor } of CHALLENGE_MARKERS) {
    if (re.test(raw.body)) return vendor;
  }
  return null;
}

const usable = (raw) => !raw.error && raw.status === 200 && !challengeVendor(raw);

const rawCache = new Map(); // url -> Promise<raw>

// One fetch per URL per run, with one retry after a pause on any failure.
function getRaw(url) {
  if (!rawCache.has(url)) {
    rawCache.set(
      url,
      (async () => {
        await gate(url);
        let raw = await doFetch(url);
        if (!usable(raw)) {
          await sleep(RETRY_PAUSE_MS);
          await gate(url);
          raw = await doFetch(url);
          raw.retried = true;
        }
        return raw;
      })()
    );
  }
  return rawCache.get(url);
}

// ---------------------------------------------------------------- headless browser

const LAUNCH_ARGS = ['--disable-blink-features=AutomationControlled'];
if (typeof process.getuid === 'function' && process.getuid() === 0) LAUNCH_ARGS.push('--no-sandbox');

const requireFromHere = createRequire(import.meta.url); // honours NODE_PATH

function loadPlaywright() {
  for (const name of ['playwright-core', 'playwright']) {
    try {
      return requireFromHere(name);
    } catch {
      // not installed under this name
    }
  }
  return null;
}

function findOnPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

function findBrowserExecutable(pw) {
  if (process.env.CHROME_PATH) return existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : null;
  for (const name of CHROME_COMMANDS) {
    const p = findOnPath(name);
    if (p) return p;
  }
  for (const p of CHROME_PATHS) if (existsSync(p)) return p;
  try {
    const bundled = pw.chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch {
    // Playwright has no bundled browser
  }
  return null;
}

let sessionPromise = null;

function getBrowserSession() {
  if (!sessionPromise) sessionPromise = openBrowser();
  return sessionPromise;
}

async function openBrowser() {
  const pw = loadPlaywright();
  if (!pw) return { unavailable: 'playwright-core is not installed' };
  const executablePath = findBrowserExecutable(pw);
  if (!executablePath) {
    return { unavailable: process.env.CHROME_PATH ? 'CHROME_PATH does not exist' : 'no Chrome or Chromium found' };
  }
  try {
    const browser = await pw.chromium.launch({ executablePath, headless: true, args: LAUNCH_ARGS });
    const context = await browser.newContext({
      userAgent: USER_AGENT,
      locale: 'en-AU',
      viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: { 'Accept-Language': 'en-AU,en;q=0.9' },
    });
    return { browser, context };
  } catch (e) {
    return { unavailable: `launch failed: ${errText(e)}` };
  }
}

async function closeBrowser() {
  if (!sessionPromise) return;
  const session = await sessionPromise;
  if (session.browser) await session.browser.close().catch(() => {});
  sessionPromise = null;
}

async function snapshot(page) {
  try {
    return await page.evaluate(() => ({
      title: document.title || '',
      text: document.body ? document.body.innerText : '',
      html: document.documentElement ? document.documentElement.outerHTML.slice(0, 100000) : '',
    }));
  } catch {
    // The page is still navigating (a challenge redirect). Try again later.
    return { title: '', text: '', html: '' };
  }
}

// Returns the challenge vendor if the rendered page is still a bot challenge.
function detectChallenge({ title, text, html }) {
  if (/Just a moment\.\.\.|Attention Required! \| Cloudflare/i.test(title)) return 'Cloudflare';
  if (/Verifying you are human|Checking your browser before accessing/i.test(text)) return 'Cloudflare';
  if (/Vercel Security Checkpoint/i.test(`${title} ${text}`)) return 'Vercel';
  if (/captcha-delivery\.com/i.test(html) && text.trim().length < 300) return 'DataDome';
  return null;
}

async function renderOnce(url) {
  const session = await getBrowserSession();
  if (session.unavailable) return { unavailable: session.unavailable };
  await gate(url);
  const page = await session.context.newPage();
  let navStatus = null;
  page.on('response', (r) => {
    try {
      if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) navStatus = r.status();
    } catch {
      // ignore responses that have gone
    }
  });
  let navError = null;
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: BROWSER_NAV_TIMEOUT_MS }).catch((e) => {
      navError = errText(e);
    });
    const deadline = Date.now() + BROWSER_WAIT_MS;
    let snap = await snapshot(page);
    let challenge = detectChallenge(snap);
    // Wait while a challenge is up, or while the page has not rendered yet.
    while ((challenge || snap.text.trim().length < 20) && Date.now() < deadline) {
      await sleep(1000);
      snap = await snapshot(page);
      challenge = detectChallenge(snap);
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    snap = await snapshot(page);
    challenge = detectChallenge(snap);
    if (navError && !snap.title && !snap.text) return { error: navError };
    return { status: navStatus, finalUrl: page.url(), title: snap.title, text: snap.text, challenge };
  } catch (e) {
    return { error: errText(e) };
  } finally {
    await page.close().catch(() => {});
  }
}

// One browser page at a time, and one render per URL per run.
let browserQueue = Promise.resolve();
const renderCache = new Map();

function renderWithBrowser(url) {
  if (!renderCache.has(url)) {
    const job = browserQueue.then(() => renderOnce(url));
    browserQueue = job.catch(() => {});
    renderCache.set(url, job);
  }
  return renderCache.get(url);
}

// ---------------------------------------------------------------- evaluation

function hostNote(finalUrl, requested) {
  try {
    const a = new URL(requested).host;
    const b = new URL(finalUrl).host;
    return a !== b ? `, redirected to ${b}` : '';
  } catch {
    return '';
  }
}

function blockLabel(raw, vendor) {
  if (vendor) return `${raw.status ?? 200} bot challenge (${vendor})`;
  if (raw.status === 429) return '429 rate limited';
  return `${raw.status} forbidden`;
}

function describeFailure(raw, requested) {
  if (raw.error) return `network error: ${raw.error}`;
  const vendor = challengeVendor(raw);
  const note = hostNote(raw.finalUrl, requested);
  if (vendor) return `${raw.status} bot challenge (${vendor}), could not verify${note}`;
  if (raw.status === 403) return `403 forbidden, could not verify (not treated as a pass)${note}`;
  if (raw.status === 429) return `429 rate limited, could not verify${note}`;
  if (raw.status === 404) return `404 not found${note}`;
  if (raw.status >= 500) return `${raw.status} server error${note}`;
  return `${raw.status} unexpected status${note}`;
}

// Per-key fallback: a listing value wins over the channel value.
function checkValue(listing, channel, key) {
  return listing[key] ?? channel.checks?.[key];
}

function checksConfigured(listing, channel) {
  return ['mustContain', 'mustNotContain', 'titleMustContain', 'titleMustNotEqual'].some((k) => {
    const v = checkValue(listing, channel, k);
    return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '';
  });
}

// page: { title, text }. Text is the HTML for plain fetches, visible text for browser renders.
// Returns every failed check joined with "; ", or null when all pass.
function contentChecks(page, listing, channel) {
  const failures = [];
  const body = norm(page.text);
  for (const s of toList(checkValue(listing, channel, 'mustContain'))) {
    if (!body.includes(norm(s))) failures.push(`content check failed: missing "${s}"`);
  }
  for (const s of toList(checkValue(listing, channel, 'mustNotContain'))) {
    if (body.includes(norm(s))) failures.push(`content check failed: found "${s}"`);
  }
  const title = norm(page.title);
  for (const s of toList(checkValue(listing, channel, 'titleMustContain'))) {
    if (!title.includes(norm(s))) failures.push(`title check failed: title "${page.title}" does not contain "${s}"`);
  }
  const notEqual = checkValue(listing, channel, 'titleMustNotEqual');
  if (notEqual && title === norm(notEqual)) failures.push(`title check failed: title is "${page.title}"`);
  return failures.length ? failures.join('; ') : null;
}

function npmPackageName(url) {
  const m = new URL(url).pathname.match(/\/package\/(.+)$/);
  if (!m) throw new Error(`cannot read npm package name from ${url}`);
  return decodeURIComponent(m[1]);
}

async function evaluateNpm(listing) {
  const pkg = npmPackageName(listing.url);
  const registryUrl = listing.checkUrl ?? `https://registry.npmjs.org/${pkg}`;
  const raw = await getRaw(registryUrl);
  if (raw.error || raw.status !== 200) {
    return {
      verified: false,
      httpStatus: raw.status,
      method: 'npm-registry',
      reason: raw.error ? `network error: ${raw.error}` : `npm registry ${raw.status}, could not confirm package`,
    };
  }
  let latest = null;
  try {
    latest = JSON.parse(raw.body)?.['dist-tags']?.latest ?? null;
  } catch {
    latest = null;
  }
  if (!latest) {
    return { verified: false, httpStatus: 200, method: 'npm-registry', reason: 'npm registry response has no dist-tags.latest' };
  }
  return {
    verified: true,
    httpStatus: 200,
    method: 'npm-registry',
    reason: `npm registry confirmed published package ${pkg} (latest ${latest}); npm web page not used, it blocks bots`,
  };
}

// Plain fetch was blocked (403, 429, challenge) or returned no listing content: render it in a headless browser.
async function evaluateBrowser(listing, channel, checkUrl, raw, label) {
  const page = await renderWithBrowser(checkUrl);
  if (page.unavailable) {
    return {
      verified: false,
      httpStatus: raw.status,
      method: 'fetch',
      reason: `${label}, could not verify; browser check unavailable (${page.unavailable})`,
    };
  }
  if (page.error) {
    return {
      verified: false,
      httpStatus: raw.status,
      method: 'browser',
      reason: `${label}, could not verify; headless browser error: ${page.error}`,
    };
  }
  const httpStatus = page.status ?? raw.status;
  const note = hostNote(page.finalUrl, checkUrl);
  if (page.challenge) {
    return {
      verified: false,
      httpStatus,
      method: 'browser',
      reason: `${httpStatus ?? '-'} bot challenge (${page.challenge}) still shown after headless browser wait, could not verify${note}`,
    };
  }
  if (httpStatus === 404 || NOT_FOUND_TITLE.test(page.title)) {
    return { verified: false, httpStatus, method: 'browser', reason: `404 not found on rendered page, not a pass${note}` };
  }
  if (httpStatus >= 400) {
    return {
      verified: false,
      httpStatus,
      method: 'browser',
      reason: `${httpStatus} on rendered page, not a pass${note}`,
    };
  }
  if (norm(page.text).length < 20) {
    return { verified: false, httpStatus, method: 'browser', reason: `rendered page has no text, not a pass${note}` };
  }
  const failed = contentChecks(page, listing, channel);
  if (failed) {
    return { verified: false, httpStatus, method: 'browser', reason: `${failed} (headless browser)${note}` };
  }
  const parts = [`verified with headless browser after ${label}`];
  if (checksConfigured(listing, channel)) parts.push('content checks passed');
  return { verified: true, httpStatus, method: 'browser', reason: parts.join(', ') + note };
}

async function evaluate(listing, channel) {
  if (listing.verify === 'npm-registry') return evaluateNpm(listing);

  const checkUrl = listing.checkUrl ?? listing.url;
  const raw = await getRaw(checkUrl);

  if (!raw.error && (raw.status === 403 || raw.status === 429 || challengeVendor(raw))) {
    return evaluateBrowser(listing, channel, checkUrl, raw, blockLabel(raw, challengeVendor(raw)));
  }
  if (raw.error || raw.status !== 200) {
    return { verified: false, httpStatus: raw.status, method: 'fetch', reason: describeFailure(raw, checkUrl) };
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw.body);
  const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : '';
  const failed = contentChecks({ title, text: raw.body }, listing, channel);
  if (failed) {
    // A 200 shell without the listing (a page drawn in JavaScript) is not a
    // failure yet. Render it. The browser result still has to pass every check.
    return evaluateBrowser(listing, channel, checkUrl, raw, '200 page without listing content');
  }
  const parts = ['200 OK'];
  if (checksConfigured(listing, channel)) parts.push('content checks passed');
  return { verified: true, httpStatus: 200, method: 'fetch', reason: parts.join(', ') + hostNote(raw.finalUrl, checkUrl) };
}

// ---------------------------------------------------------------- output helpers

function orderListing(listing) {
  const out = {};
  for (const k of LISTING_KEY_ORDER) if (k in listing) out[k] = listing[k];
  for (const k of Object.keys(listing)) if (!(k in out)) out[k] = listing[k];
  return out;
}

// What a reader of the site would see, per listing. Used to decide whether to write.
function resultSignature(data) {
  const rows = [];
  for (const p of data.products) {
    for (const [channelId, l] of Object.entries(p.listings)) {
      rows.push([p.slug, channelId, l.status ?? null, l.verified ?? null, l.httpStatus ?? null, l.reason ?? null, l.method ?? null]);
    }
  }
  return JSON.stringify(rows);
}

function renderSummary(rows, totals, channels) {
  const lines = [];
  lines.push('');
  lines.push('Channel'.padEnd(24) + 'Listings'.padStart(9) + 'Verified'.padStart(10) + 'Shown'.padStart(8) + 'Browser'.padStart(9));
  for (const c of channels) {
    const r = rows.get(c.id);
    if (!r || r.listings === 0) continue;
    lines.push(
      c.name.slice(0, 23).padEnd(24) +
        String(r.listings).padStart(9) +
        String(r.verified).padStart(10) +
        String(r.shown).padStart(8) +
        String(r.browser).padStart(9)
    );
  }
  lines.push('-'.repeat(60));
  lines.push(
    'Total'.padEnd(24) +
      String(totals.listings).padStart(9) +
      String(totals.verified).padStart(10) +
      String(totals.shown).padStart(8) +
      String(totals.browser).padStart(9)
  );
  lines.push('');
  lines.push(`Failures (${totals.failed}):`);
  for (const f of totals.failures) {
    lines.push(`  ${f.channel} | ${f.product} | ${f.httpStatus ?? '-'} | ${f.reason}`);
  }
  if (totals.skipped) lines.push(`Skipped (no URL yet): ${totals.skipped}`);
  for (const w of totals.warnings) lines.push(`Warning: ${w}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- modes

async function probe() {
  if (!PROBE_URL) throw new Error('--probe needs a URL');
  new URL(PROBE_URL);
  const data = JSON.parse(await readFile(DATA_FILE, 'utf8'));
  const channel = PROBE_CHANNEL
    ? data.channels.find((c) => c.id === PROBE_CHANNEL)
    : { id: 'probe', name: 'probe', checks: {} };
  if (!channel) throw new Error(`unknown channel "${PROBE_CHANNEL}"`);
  try {
    const result = await evaluate({ url: PROBE_URL, status: 'live' }, channel);
    console.log(JSON.stringify({ url: PROBE_URL, channel: channel.id, ...result }, null, 2));
  } finally {
    await closeBrowser();
  }
}

async function main() {
  if (PROBE_URL !== undefined && PROBE_URL !== null) return probe();
  if (PROBE_URL === null) throw new Error('--probe needs a URL');

  const raw = await readFile(DATA_FILE, 'utf8');
  const before = JSON.parse(raw);
  const data = JSON.parse(raw);
  const channels = data.channels;
  const channelById = new Map(channels.map((c) => [c.id, c]));

  const jobs = [];
  for (const product of data.products) {
    for (const [channelId, listing] of Object.entries(product.listings)) {
      const channel = channelById.get(channelId);
      if (!channel) throw new Error(`${product.slug}: unknown channel "${channelId}"`);
      jobs.push({ product, channelId, channel, listing });
    }
  }

  const runAt = new Date().toISOString();
  const rows = new Map(channels.map((c) => [c.id, { listings: 0, verified: 0, shown: 0, browser: 0 }]));
  const totals = {
    listings: 0, checked: 0, verified: 0, shown: 0, failed: 0, skipped: 0,
    browser: 0, browserVerified: 0, failures: [], promoted: [], warnings: [],
  };
  const started = Date.now();

  for (const job of jobs) {
    const { product, channelId, listing } = job;
    if (listing.status === 'manual_verified' && !listing.manualVerifiedAt) {
      totals.warnings.push(`${product.slug}/${channelId}: manual_verified without manualVerifiedAt, not shown`);
    }
  }

  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const job = jobs[next++];
      const { channel, listing } = job;
      if (!listing.url && !listing.checkUrl) {
        totals.skipped++;
        continue;
      }
      let result;
      try {
        result = await evaluate(listing, channel);
      } catch (e) {
        result = { verified: false, httpStatus: null, method: 'fetch', reason: `check error: ${errText(e)}` };
      }
      job.result = result;
    }
  }

  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  } finally {
    await closeBrowser();
  }

  for (const job of jobs) {
    const { product, channelId, channel, listing, result } = job;
    const r = rows.get(channelId);
    r.listings++;
    totals.listings++;
    // Listings with no URL yet are not fetched, but they still count as listings.
    if (!result) continue;
    listing.verified = result.verified;
    listing.checkedAt = runAt;
    listing.httpStatus = result.httpStatus;
    listing.method = result.method;
    listing.reason = result.reason;
    if (result.verified && listing.autoPromote === true && listing.status === 'pending') {
      listing.status = 'live';
      totals.promoted.push(`${product.slug}/${channelId}`);
    }
    totals.checked++;
    if (result.method === 'browser') {
      r.browser++;
      totals.browser++;
      if (result.verified) totals.browserVerified++;
    }
    if (result.verified) {
      r.verified++;
      totals.verified++;
    } else {
      totals.failed++;
      totals.failures.push({
        channel: channel.name,
        product: product.code ?? product.slug,
        url: listing.checkUrl ?? listing.url,
        httpStatus: result.httpStatus,
        reason: result.reason,
      });
    }
  }
  // What a reader sees. A manual_verified listing shows even when its check fails.
  for (const job of jobs) {
    if (isShown(job.listing)) {
      rows.get(job.channelId).shown++;
      totals.shown++;
    }
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(renderSummary(rows, totals, channels));
  console.log('');
  console.log(
    `Checked ${totals.checked} listings in ${seconds}s. ` +
      `Verified ${totals.verified}, shown on site ${totals.shown}, failed ${totals.failed}. ` +
      `Headless browser: ${totals.browser} checked, ${totals.browserVerified} verified.` +
      (totals.promoted.length ? ` Auto-promoted: ${totals.promoted.join(', ')}.` : '')
  );

  const changed = resultSignature(before) !== resultSignature(data);
  if (DRY_RUN) {
    console.log(`Dry run: no files written. Results ${changed ? 'would change' : 'would not change'} the data files.`);
    return;
  }
  if (!changed) {
    console.log('No change to verified, status, httpStatus, reason or method. Files not written.');
    return;
  }

  // Something other than timestamps changed: write, with lastChecked.
  for (const product of data.products) {
    for (const [id, listing] of Object.entries(product.listings)) {
      product.listings[id] = orderListing(listing);
    }
  }
  data.lastChecked = runAt;
  const dataOut = JSON.stringify(data, null, 2) + '\n';
  await writeFile(DATA_FILE, dataOut, 'utf8');

  const report = {
    runAt,
    listingsInFile: jobs.length,
    checked: totals.checked,
    verified: totals.verified,
    shownOnSite: totals.shown,
    failed: totals.failed,
    skippedNoUrl: totals.skipped,
    browserChecked: totals.browser,
    browserVerified: totals.browserVerified,
    autoPromoted: totals.promoted,
    byChannel: Object.fromEntries(
      channels
        .filter((c) => rows.get(c.id).listings > 0)
        .map((c) => {
          const r = rows.get(c.id);
          const failures = totals.failures
            .filter((f) => f.channel === c.name)
            .map(({ product, httpStatus, reason, url }) => ({ product, url, httpStatus, reason }));
          return [c.id, { listings: r.listings, verified: r.verified, shownOnSite: r.shown, browserChecked: r.browser, failures }];
        })
    ),
  };
  await writeFile(REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${path.relative(ROOT, DATA_FILE)} and ${path.relative(ROOT, REPORT_FILE)}.`);
}

main().catch((e) => {
  console.error(`check-availability failed: ${errText(e)}`);
  process.exitCode = 1;
});
