# www.wssl.org runbook

For whoever handles problems with the WSSL website while the site owner (Wei) is away: a board
member, a developer, or a Claude session. Last updated 2026-12-17.

## The short version

- **`main` on github.com/wssl2026/wssl-cms is the live site.** Every push to `main` is on
  www.wssl.org about a minute later. Editors' saves in `/admin` are commits to `main` too.
- **github.com/weitang2022/wssl-cms is an old copy** (last updated September 2026). Don't work there.
- Before you push: `git pull --rebase`, then `npm ci`, `npm test`, `npm run build`,
  `npm run check-links`. All must pass.
- After you push: confirm the "Cloudflare Pages" check on your commit passed, then open the
  page you changed on www.wssl.org.
- To undo a bad change: `git revert <commit>` and push. Never force-push: editors commit to
  `main` all the time.
- Some things can't be done from the repo: the Cloudflare dashboard, DNS, editor sign-in
  access, Anthropic billing, inLeague. Write down exactly what is needed and leave it for Wei.

## What is where

| Path | What it is |
| --- | --- |
| `src/content/pages/<section>/*.md` | Every page. Find a page by searching for its text: `grep -rn "some words" src/content` |
| `src/data/home.json` | Home page: announcement cards, field-closure status, the row of buttons (Register, Divisions, Schedules, Fields, Donate, Shop) |
| `src/data/alerts.json` | The rainout / closure banner across the top of every page (`active: true` shows it) |
| `src/data/nav.json` | The menu. A section page with no text of its own lists its pages from here (`src/lib/section-index.ts`) |
| `src/data/site.json` | Site name, contact email, registration link |
| `public/_redirects` | Old wssl.org addresses (Mura `/index.cfm/...`, `/sites/...`) sent to the new pages, all 301 |
| `public/admin/` | The editor (Sveltia CMS). `config.yml` defines what editors can edit |
| `functions/api/chat.ts`, `functions/_lib/` | Ask WSSL, the chatbot |
| `functions/api/cms/` | Editor sign-in and the GitHub proxy that saves editors' changes |
| `scripts/` | Build steps (`build-corpus.ts` makes the chatbot's page index) and the link checks |
| `wrangler.toml` | Chatbot settings that aren't secret: models, daily cap |
| `tests/` | Vitest; `npm test` |

How the editor works and how Ask WSSL answers are covered in `README.md`. Editing help for
board members is in `docs/editors.md`.

## Who controls what

| Thing | Where | Who can change it |
| --- | --- | --- |
| Site code and pages | GitHub `wssl2026/wssl-cms` | anyone with push access; editors through `/admin` |
| Hosting, build, secrets (`ANTHROPIC_API_KEY`, `GITHUB_BOT_TOKEN`, `CMS_SESSION_SECRET`, `QUESTION_LOG_SECRET`) | Cloudflare Pages project `wssl-cms`, in the WSSL Secretary Cloudflare account | Wei |
| Editor sign-in (who may open `/admin`) | Cloudflare Zero Trust → Access, same account | Wei |
| DNS for wssl.org: `www` points to `wssl-cms.pages.dev`; a rule sends `wssl.org` to `www.wssl.org` (302) | Cloudflare, in **inLeague's** account | Wei, with inLeague |
| Registration, schedules, eTrainU, donations (`inleague.wssl.org`) | inLeague | inLeague |
| Chatbot billing (prepaid credits) | Anthropic Console | Wei |
| Old site (Mura, `cms.wssl.org`) | inLeague's server, being shut down | inLeague. Nothing on the new site depends on it |

Editors sign in at https://www.wssl.org/admin/, which forwards to https://wssl-cms.pages.dev/admin/.
Cloudflare Access can only protect that pages.dev address, because the wssl.org DNS zone is in
inLeague's Cloudflare account.

## Common problems

### A link doesn't work

1. Find it: `grep -rn "part-of-the-address" src/content src/data`.
2. **inLeague links:** inLeague retired its old "Classic" pages on 2026-10-05. Addresses like
   `/Registration/regStatus`, `/Registration/Index`, `/eTrainU` or `/inleague/schedule/...` no
   longer work. Use `https://inleague.wssl.org/` (opens the sign-in page; families then choose
   "Register players") or a page under `https://inleague.wssl.org/app/...`. Field closures are
   on our home page (`fieldStatus` in `src/data/home.json`), not inLeague.
3. To check every link to other sites: `npm run build && npm run check-external-links`. Opening
   inLeague's `/app/` pages needs headless Chromium: `npx playwright-core install chromium-headless-shell`.
4. Change only that link, commit as `fix(content): ...`, push, then open the page on the live site
   and click the link.

### An old wssl.org address gives "page not found"

Add a line to `public/_redirects`: `old-path  /new-path/  301`. Add a case to
`tests/redirects.test.ts` when the rule is a new pattern.

### A page is blank or shows the wrong thing

Look at the page's `.md` file first. If the page itself is right, check `src/data/nav.json` (menu)
and `src/lib/section-index.ts` (section pages without text list their child pages).

### Ask WSSL gives a wrong answer or says it can't find something

How it answers: the build writes `functions/_lib/index.json`, a one-line summary of every page.
The home page is carried whole, up to 3,000 characters, because its announcement cards hold
the season dates. For each question, Claude Haiku picks pages from that list, and Claude Sonnet
reads them and writes the answer. Today's New York date is sent with every question.

- **Most wrong answers come from the page content.** Fix the page; the chatbot uses the new
  text after the next deploy.
- Test on the live site with the snippet under "Checking your work". Each question costs about
  5 cents and counts toward the daily cap, so ask no more than about 10 per fix.
- Code: `functions/_lib/providers/anthropic-index.ts`, `functions/_lib/read-pages.ts`,
  `scripts/lib/index-map.ts`. Tests: `tests/anthropic-index-provider.test.ts`,
  `tests/index-map.test.ts`. Run locally, the chatbot can't call the model, because there is no
  API key outside Cloudflare.

### Ask WSSL says "reached its daily limit" or "unavailable"

- Daily limit: `DAILY_CAP` in `wrangler.toml` (200 questions per UTC day). Raise it only if real
  families are hitting it.
- "Unavailable" on every question usually means the Anthropic credit balance ran out. That's
  for Wei: Anthropic Console → Billing.

### Editors can't sign in, or can't save

- Can't sign in: their address isn't on the Cloudflare Access list. That's for Wei.
- 403 on every save: `backend.repo` in `public/admin/config.yml` must match `GITHUB_REPO` in
  `wrangler.toml` (`wssl2026/wssl-cms`).
- Tell editors to use https://www.wssl.org/admin/ and never the old `cms.wssl.org/admin`.

### The whole site is down

1. Open https://wssl-cms.pages.dev/. If it works but www.wssl.org doesn't, it's DNS, which is in
   inLeague's account. That's for Wei.
2. If both are broken right after a push, revert that commit and push. Wei can also roll back
   to an earlier deployment in the Cloudflare Pages dashboard.
3. Going back to the old site (only Wei, with inLeague, and only while inLeague still runs the
   old server): turn off the wssl.org → www redirect rule, and point `www` back to `wssl.org`
   (proxied).

## Checking your work

```bash
git pull --rebase
npm ci
npm test
npm run build
npm run check-links
git push            # live in about a minute
```

Did the deploy pass? Use your commit's SHA; this works without signing in:

```bash
curl -s https://api.github.com/repos/wssl2026/wssl-cms/commits/<sha>/check-runs | grep -E '"(name|status|conclusion)"'
```

Ask the live chatbot a question (Node 24; replace the question):

```bash
node --input-type=module -e '
const q = process.argv[1], B = "https://www.wssl.org";
const r = await fetch(B + "/api/chat", { method: "POST",
  headers: { "Content-Type": "application/json", Origin: B },
  body: JSON.stringify({ messages: [{ role: "user", content: q }] }) });
let text = "", cites = [];
for (const l of (await r.text()).split("\n")) if (l.startsWith("data:")) {
  const d = JSON.parse(l.slice(5));
  if (d.type === "text") text += d.text;
  if (d.type === "citation") cites.push(d.url);
  if (d.type === "error") text += "[error] " + d.message;
}
console.log(r.status, text, "\nsources:", cites.join(" "));
' "when does the spring season start?"
```

The site is a Cloudflare Pages site, so `npm run preview` (`wrangler pages dev dist`) serves it
locally with its functions. The editor and the chatbot need secrets that only Cloudflare has.

## Working from a Claude cloud session

- Start the session on the repository **wssl2026/wssl-cms**. It reads `CLAUDE.md` and this file.
- A cloud session usually can push only its own branch. Push the branch, open a pull request to
  `main`, and say so. Wei merges it, from a phone if need be (GitHub app → the pull request → Merge).
- The session checks the live site with `curl` and the `node` snippet above. Its environment's
  network access must allow `www.wssl.org`, `wssl-cms.pages.dev`, `inleague.wssl.org` and
  `api.github.com`. `npm run check-external-links` also needs the other sites the pages link
  to, and the Chromium download (`cdn.playwright.dev`). If a site is blocked, say which one and
  check what you can.

## Open items (2026-12-17)

- **Broken links to other sites**, all copied over from the old site. Each needs a new address
  or should be removed:
  - Home page Shop button: `uniforms.u90soccer.com` no longer exists. The new Spiritwear store
    address has to come from whoever runs it.
  - Travel Training (`/schedules/training-schedules/travel-training/`): its Google Doc was deleted.
    Ask the travel program for the new document.
  - Randall's Island (`/fields/randalls-island/`): the park map PDF moved.
  - Referees › Working with Coaches: AYSO's "parents" page moved.
  - Referees › Study Guides: the 2021 National Referee Program Manual site (`ayso1ref.com`) is gone.
  - Referees › Referee Resources: a US Soccer file on Box is gone.
- **Weekly link check** (`.github/workflows/link-check.yml`): if the file isn't in the repo yet,
  it's still waiting on Wei's laptop for a GitHub sign-in that allows workflow files. Once it's
  in, it runs every Monday and opens the issue "Broken links on www.wssl.org" when something breaks.
- The home page card still says Spring 2027 registration "opens on November 21". It opened on
  that date, so it should say registration is open.
- The two tryout sign-up links on the Tryouts page point to inLeague events. Someone signed in to
  inLeague should check they are this season's.
- The game schedule links (Schedules › Core Games) point at this season's divisions in inLeague.
  Check them once the spring schedule is published.
- In January 2027: change the wssl.org → www redirect rule from 302 to 301 (DNS, Wei).
- Facebook links can't be checked automatically; check them by hand now and then.
