// Checks every link from the built site (dist/) to other sites. Run after `npm run build`.
//   npm run check-external-links -- [--report path.md]
// Plain web requests for most links; inLeague's /app/ pages are opened in headless Chromium
// (playwright-core), because that app answers 200 for any address and shows its 404 only
// after it renders. Exits 1 when any link is broken; "look at by hand" links do not fail it.
import { readFileSync, writeFileSync } from 'node:fs';
import fg from 'fast-glob';
import {
  type AppResult, type Checked, type HttpResult,
  externalLinksFromHtml, externalLinksFromPdf, formatReport, judgeHttp, judgeInleagueApp, needsBrowser,
} from './lib/external-links';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 wssl-link-check';
const TIMEOUT_MS = 20_000;

function pagePath(file: string): string {
  return file.replace(/^dist/, '').replace(/index\.html$/, '');
}

function collect(): Map<string, Set<string>> {
  const pages = new Map<string, Set<string>>();
  const add = (url: string, page: string) => { if (!pages.has(url)) pages.set(url, new Set()); pages.get(url)!.add(page); };
  for (const file of fg.sync('dist/**/*.html')) for (const u of externalLinksFromHtml(readFileSync(file, 'utf8'))) add(u, pagePath(file));
  for (const file of fg.sync('dist/**/*.pdf')) for (const u of externalLinksFromPdf(readFileSync(file, 'latin1'))) add(u, pagePath(file));
  return pages;
}

async function fetchOnce(url: string): Promise<HttpResult> {
  try {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    await res.body?.cancel();
    return { url, status: res.status, finalUrl: res.url || url };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    return { url, error: err.cause?.code ?? err.cause?.message ?? err.message };
  }
}

async function checkHttp(url: string): Promise<HttpResult> {
  const first = await fetchOnce(url);
  // One retry for answers that are often momentary.
  if (first.status === undefined || first.status >= 500 || first.status === 429) {
    await new Promise((r) => setTimeout(r, 3000));
    return fetchOnce(url);
  }
  return first;
}

async function checkApp(urls: string[]): Promise<Map<string, AppResult>> {
  const out = new Map<string, AppResult>();
  if (!urls.length) return out;
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ userAgent: UA });
    for (const url of urls) {
      try {
        await page.goto(url, { waitUntil: 'networkidle', timeout: 45_000 });
        await page.waitForTimeout(1500);
        const text = await page.locator('body').innerText();
        const rows = await page.locator('tr').count();
        out.set(url, { url, finalUrl: page.url(), text, rows });
      } catch (e) {
        out.set(url, { url, finalUrl: url, text: '', rows: 0, error: (e as Error).message.split('\n')[0] });
      }
    }
  } finally {
    await browser.close();
  }
  return out;
}

async function pool<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

const pages = collect();
const urls = [...pages.keys()].sort();
const appUrls = urls.filter(needsBrowser);
const httpUrls = urls.filter((u) => !needsBrowser(u));
console.log(`checking ${urls.length} links to other sites (${appUrls.length} inLeague app pages in a browser)`);

const httpResults = await pool(httpUrls, 8, checkHttp);
const appResults = await checkApp(appUrls);

const checked: Checked[] = [
  ...httpResults.map((r) => ({ url: r.url, verdict: judgeHttp(r), pages: [...pages.get(r.url)!].sort() })),
  ...appUrls.map((u) => ({ url: u, verdict: judgeInleagueApp(appResults.get(u)!), pages: [...pages.get(u)!].sort() })),
];

const report = formatReport(checked, new Date().toISOString().slice(0, 10));
console.log(report);
const at = process.argv.indexOf('--report');
if (at > 0 && process.argv[at + 1]) writeFileSync(process.argv[at + 1], report);

if (checked.some((c) => c.verdict.level === 'fail')) process.exit(1);
