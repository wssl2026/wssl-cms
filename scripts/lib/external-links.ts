// Links from the built site to other sites: finding them, and judging what a check found.
// The network and browser work lives in scripts/check-external-links.ts; everything here is pure.

/** Hosts the internal link check already covers (scripts/lib/links.ts treats them as our own pages),
 *  plus "www.wssl", a cut-off link to ourselves that a PDF auto-linked. */
const OWN_HOST = /^(?:www\.|cms\.)?wssl(?:\.org)?$/i;

export const INLEAGUE_HOST = 'inleague.wssl.org';

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/');
}

function keep(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (OWN_HOST.test(url.hostname)) return null;
  // PDFs auto-link stray words ("https://ayso/", "http://www.wssl/"); a real site name has a dot.
  if (!url.hostname.includes('.')) return null;
  url.hash = '';
  return url.href;
}

/** Absolute http(s) links in <a href> on a built page, minus links to wssl.org itself. */
export function externalLinksFromHtml(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*?\shref="(https?:\/\/[^"]+)"/gi)) {
    const url = keep(decodeEntities(m[1]).trim());
    if (url) out.add(url);
  }
  return [...out];
}

/** Link targets in a PDF's link annotations (/URI (…)), read as latin1 text. */
export function externalLinksFromPdf(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\/URI\s*\(((?:\\.|[^\\)])*)\)/g)) {
    const raw = m[1].replace(/\\(.)/g, '$1').trim();
    const url = keep(raw);
    if (url) out.add(url);
  }
  return [...out];
}

/** inLeague's new app answers 200 for any /app/ address, so only a browser can tell. */
export function needsBrowser(url: string): boolean {
  const u = new URL(url);
  return u.hostname === INLEAGUE_HOST && u.pathname.startsWith('/app/');
}

export type Level = 'ok' | 'warn' | 'fail';
export interface Verdict { level: Level; note: string }

export interface HttpResult {
  url: string;
  /** Final HTTP status after redirects; absent when the request never got an answer. */
  status?: number;
  finalUrl?: string;
  /** Network error or timeout text. */
  error?: string;
}

/** Sites that block automated requests answer these even when the page is fine for people. */
// Facebook answers 400 to any request that isn't a signed-in browser.
const BOT_BLOCK = new Set([400, 401, 403, 405, 406, 429, 999]);

function isHomeOrLogin(path: string): boolean {
  const p = path.replace(/\/+$/, '').toLowerCase();
  return p === '' || p === '/app' || p === '/app/login' || p === '/main/login' || p === '/login';
}

export function judgeHttp(r: HttpResult): Verdict {
  if (r.status === undefined) {
    const err = r.error ?? 'no answer';
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|certificate|CERT_/i.test(err)) return { level: 'fail', note: err };
    return { level: 'warn', note: `no answer (${err})` };
  }
  if (r.status === 404 || r.status === 410) return { level: 'fail', note: `page not found (${r.status})` };
  if (r.status >= 500) return { level: 'fail', note: `site error (${r.status})` };
  // Google Forms with file-upload questions ask everyone to sign in to Google first.
  if (r.status === 401 && /^docs\.google\.com$/.test(new URL(r.url).hostname) && new URL(r.url).pathname.startsWith('/forms/')) {
    return { level: 'ok', note: 'needs a Google sign-in' };
  }
  if (BOT_BLOCK.has(r.status)) return { level: 'warn', note: `site refused the automated check (${r.status}); check by hand` };
  if (r.status >= 400) return { level: 'fail', note: `error (${r.status})` };

  const from = new URL(r.url);
  const to = new URL(r.finalUrl ?? r.url);
  // A deep link that lands on the site's home or sign-in page has lost its destination,
  // as inleague.wssl.org/eTrainU did once inLeague retired its old pages.
  if (!isHomeOrLogin(from.pathname) && to.hostname === from.hostname && isHomeOrLogin(to.pathname)) {
    const note = `now redirects to ${to.pathname} (the home or sign-in page)`;
    return from.hostname === INLEAGUE_HOST ? { level: 'fail', note } : { level: 'warn', note };
  }
  return { level: 'ok', note: String(r.status) };
}

export interface AppResult {
  url: string;
  finalUrl: string;
  /** Visible text of the page once the app has rendered. */
  text: string;
  /** Number of table rows on the page (game schedules are tables). */
  rows: number;
  error?: string;
}

export function judgeInleagueApp(r: AppResult): Verdict {
  if (r.error) return { level: 'warn', note: `could not load (${r.error})` };
  if (/\b404\b[\s\S]{0,40}Nothing here|Page Not Found/i.test(r.text)) return { level: 'fail', note: 'inLeague shows "404 Oops. Nothing here"' };
  const to = new URL(r.finalUrl);
  if (to.pathname.startsWith('/app/login') && !new URL(r.url).pathname.startsWith('/app/login')) {
    return { level: 'ok', note: 'needs an inLeague sign-in (not checked past it)' };
  }
  if (to.pathname.startsWith('/app/schedule/') && r.rows === 0) {
    return { level: 'warn', note: 'schedule shows no games' };
  }
  return { level: 'ok', note: 'loads' };
}

export interface Checked { url: string; verdict: Verdict; pages: string[] }

/** Markdown report of the links that need attention, most serious first. */
export function formatReport(checked: Checked[], when: string): string {
  const failed = checked.filter((c) => c.verdict.level === 'fail');
  const warned = checked.filter((c) => c.verdict.level === 'warn');
  const lines = [
    `Checked ${checked.length} links from www.wssl.org to other sites on ${when}.`,
    '',
    `**${failed.length} broken**, ${warned.length} to look at by hand, ${checked.length - failed.length - warned.length} fine.`,
  ];
  const section = (title: string, list: Checked[]) => {
    if (!list.length) return;
    lines.push('', `### ${title}`, '');
    for (const c of [...list].sort((a, b) => a.url.localeCompare(b.url))) {
      const pages = c.pages.slice(0, 5).map((p) => `[${p}](https://www.wssl.org${encodeURI(p)})`).join(', ');
      const more = c.pages.length > 5 ? ` and ${c.pages.length - 5} more` : '';
      lines.push(`- ${c.url}\n  ${c.verdict.note}. On: ${pages}${more}`);
    }
  };
  section('Broken', failed);
  section('Look at by hand', warned);
  return lines.join('\n') + '\n';
}
