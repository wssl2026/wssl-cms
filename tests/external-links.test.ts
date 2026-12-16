import { describe, expect, it } from 'vitest';
import {
  externalLinksFromHtml, externalLinksFromPdf, formatReport, judgeHttp, judgeInleagueApp, needsBrowser,
} from '../scripts/lib/external-links';

describe('externalLinksFromHtml', () => {
  it('finds links to other sites and skips our own, mail and relative links', () => {
    const html = `
      <a href="https://inleague.wssl.org/app/schedule/7?tab=allGames&amp;includeUnpublished=0">EPIC</a>
      <a class="x" href="https://forms.gle/abc#top">Form</a>
      <a href="https://www.wssl.org/about/">ours</a>
      <a href="https://cms.wssl.org/admin/">old admin</a>
      <a href="/registration/">relative</a>
      <a href="mailto:info@wssl.org">mail</a>
      <link href="https://fonts.googleapis.com/css">`;
    expect(externalLinksFromHtml(html).sort()).toEqual([
      'https://forms.gle/abc',
      'https://inleague.wssl.org/app/schedule/7?tab=allGames&includeUnpublished=0',
    ]);
  });
});

describe('externalLinksFromPdf', () => {
  it('reads link annotations, including escaped parentheses', () => {
    const pdf = '<< /S /URI /URI (https://inleague.wssl.org/app/eTrainU) >> stuff /URI(https://example.org/a\\(b\\)) /URI (http://www.wssl.org/x) /URI (https://downloads/) /URI (http://www.wssl/)';
    expect(externalLinksFromPdf(pdf)).toEqual(['https://inleague.wssl.org/app/eTrainU', 'https://example.org/a(b)']);
  });
});

describe('needsBrowser', () => {
  it('is true only for inLeague app pages', () => {
    expect(needsBrowser('https://inleague.wssl.org/app/eTrainU')).toBe(true);
    expect(needsBrowser('https://inleague.wssl.org/Registration/regStatus')).toBe(false);
    expect(needsBrowser('https://example.org/app/x')).toBe(false);
  });
});

describe('judgeHttp', () => {
  it('fails pages that are gone, like the retired inLeague register page', () => {
    expect(judgeHttp({ url: 'https://inleague.wssl.org/Registration/regStatus', status: 404 }).level).toBe('fail');
    expect(judgeHttp({ url: 'https://example.org/x', status: 503 }).level).toBe('fail');
    expect(judgeHttp({ url: 'https://gone.example/', error: 'ENOTFOUND' }).level).toBe('fail');
  });

  it('fails an inLeague deep link that now lands on the home or sign-in page', () => {
    const v = judgeHttp({ url: 'https://inleague.wssl.org/eTrainU', status: 200, finalUrl: 'https://inleague.wssl.org/app/' });
    expect(v.level).toBe('fail');
    expect(v.note).toContain('/app/');
  });

  it('only warns when another site sends a deep link to its home page', () => {
    expect(judgeHttp({ url: 'https://example.org/deep/page', status: 200, finalUrl: 'https://example.org/' }).level).toBe('warn');
  });

  it('accepts working links, including the inLeague root and its http-to-https redirect', () => {
    expect(judgeHttp({ url: 'https://inleague.wssl.org/', status: 200, finalUrl: 'https://inleague.wssl.org/app/login' }).level).toBe('ok');
    expect(judgeHttp({ url: 'http://inleague.wssl.org/', status: 200, finalUrl: 'https://inleague.wssl.org/app/login' }).level).toBe('ok');
    expect(judgeHttp({ url: 'https://inleague.wssl.org/invoices/donations', status: 200, finalUrl: 'https://inleague.wssl.org/app/donations' }).level).toBe('ok');
  });

  it('accepts Google Forms that ask for a Google sign-in (file uploads)', () => {
    const v = judgeHttp({ url: 'https://docs.google.com/forms/d/e/1FAIpQ/viewform?usp=sf_link', status: 401 });
    expect(v).toEqual({ level: 'ok', note: 'needs a Google sign-in' });
    expect(judgeHttp({ url: 'https://docs.google.com/document/d/abc/edit', status: 401 }).level).toBe('warn');
  });

  it('only warns for bot blocks and timeouts, which people may not see', () => {
    expect(judgeHttp({ url: 'https://www.facebook.com/wssl', status: 403 }).level).toBe('warn');
    expect(judgeHttp({ url: 'https://www.facebook.com/wsslnyc/', status: 400 }).level).toBe('warn');
    expect(judgeHttp({ url: 'https://slow.example/', error: 'TimeoutError' }).level).toBe('warn');
  });
});

describe('judgeInleagueApp', () => {
  const base = { url: 'https://inleague.wssl.org/app/x', finalUrl: 'https://inleague.wssl.org/app/x', text: '', rows: 0 };

  it('fails a page the app does not know', () => {
    expect(judgeInleagueApp({ ...base, text: 'Login Main Menu 404 Oops. Nothing here...' }).level).toBe('fail');
  });

  it('accepts pages that need a sign-in', () => {
    const v = judgeInleagueApp({ ...base, url: 'https://inleague.wssl.org/app/eTrainU', finalUrl: 'https://inleague.wssl.org/app/login' });
    expect(v.level).toBe('ok');
    expect(v.note).toContain('sign-in');
  });

  it('warns when a schedule shows no games, and accepts one that does', () => {
    const sched = 'https://inleague.wssl.org/app/schedule/1/ABC?tab=allGames';
    expect(judgeInleagueApp({ ...base, url: sched, finalUrl: sched, rows: 0 }).level).toBe('warn');
    expect(judgeInleagueApp({ ...base, url: sched, finalUrl: sched, rows: 40 }).level).toBe('ok');
  });

  it('warns, not fails, when the page could not load', () => {
    expect(judgeInleagueApp({ ...base, error: 'Timeout 45000ms exceeded' }).level).toBe('warn');
  });
});

describe('formatReport', () => {
  it('lists broken links first with the pages they are on, and omits fine ones', () => {
    const md = formatReport([
      { url: 'https://ok.example/', verdict: { level: 'ok', note: '200' }, pages: ['/'] },
      { url: 'https://b.example/', verdict: { level: 'warn', note: 'site refused the automated check (403); check by hand' }, pages: ['/about/'] },
      { url: 'https://a.example/', verdict: { level: 'fail', note: 'page not found (404)' }, pages: ['/registration/register-for-core/', '/assets/legacy/File/A Guide.pdf'] },
    ], '2026-12-21');
    expect(md).toContain('**1 broken**, 1 to look at by hand, 1 fine.');
    expect(md.indexOf('### Broken')).toBeLessThan(md.indexOf('### Look at by hand'));
    expect(md).toContain('[/registration/register-for-core/](https://www.wssl.org/registration/register-for-core/)');
    expect(md).toContain('(https://www.wssl.org/assets/legacy/File/A%20Guide.pdf)');
    expect(md).not.toContain('ok.example');
  });
});
