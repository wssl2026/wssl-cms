import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// A hard line break ("\" at the end of a line) renders as a literal backslash when nothing
// follows it in the block, and a "1) step" line right after one starts an ordered list, which
// leaves the backslashes inside the list items. Both came from the migration's <br> handling.
function mdFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? mdFiles(p) : p.endsWith('.md') ? [p] : [];
  });
}

const endsInBreak = (l: string) => /(^|[^\\])\\\s*$/.test(l);

describe('content markdown', () => {
  const files = mdFiles('src/content/pages');

  it('has no hard break with nothing after it in its block', () => {
    const bad: string[] = [];
    for (const f of files) {
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((l, i) => {
        const next = (lines[i + 1] ?? '').trim();
        if (endsInBreak(l) && (next === '' || next.startsWith('</'))) bad.push(`${f}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('has no "1) step" line that would start a list after a hard break', () => {
    const bad: string[] = [];
    for (const f of files) {
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((l, i) => {
        if (i && endsInBreak(lines[i - 1]) && /^\s*\d+\)\s/.test(l)) bad.push(`${f}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });
});
