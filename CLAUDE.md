# Working on wssl-cms

This repository is www.wssl.org, the West Side Soccer League's public website. Read
`docs/runbook.md` before changing anything. It covers what is where, who controls what, common
problems, and the open items.

## Rules

- `main` on `wssl2026/wssl-cms` is the live site: a push is on www.wssl.org in about a minute.
  `weitang2022/wssl-cms` is an old copy; never work there.
- Run `git pull --rebase` right before every push. Editors save through `/admin` straight to
  `main`. Never force-push and never rewrite history.
- Before pushing, all of these must pass: `npm ci`, `npm test`, `npm run build`,
  `npm run check-links`. After pushing, confirm the "Cloudflare Pages" check on the commit
  passed and look at the changed page on the live site.
- If you can't push to `main` (for example, a session limited to its own branch), push your
  branch, open a pull request to `main`, and say so in your report. A site admin merges it.
- Make the smallest change that fixes the problem. In page Markdown, change only the lines you
  need; editors keep working on the same files.
- Never touch secrets: no `.dev.vars`, no API keys, no tokens in files or commands. Never sign
  in anywhere. The Cloudflare dashboard, DNS, editor access, Anthropic billing and inLeague are
  out of reach. Say what is needed there, and leave it for a site admin.
- Testing Ask WSSL on the live site costs money (about 5 cents a question). Ask no more than
  about 10 questions per fix.
- Commit messages: `fix(content): …`, `fix(chat): …`, `feat(…): …`. Say in plain English what
  was wrong, who reported it, and what changed.
- When you report back, say: what was wrong, the commit, how you checked it on the live site,
  and anything left for a site admin. Replies meant for board members or families should be short and
  free of technical terms.
- If you change how the site is run, update `docs/runbook.md`, and keep its open items current.
