import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import nav from '../src/data/nav.json';
import { sectionIndexFor } from '../src/lib/section-index';
import { urlFor } from '../src/lib/pages';

const tree = [
  { label: 'Schedules', href: '/schedules/', children: [
    { label: 'Game Schedules', href: '', children: [
      { label: 'Core Games', href: '/schedules/game-schedules/core-games/', children: [] },
    ] },
    { label: 'Training Schedules', href: '/schedules/training-schedules/', children: [
      { label: 'Winter', href: '/schedules/training-schedules/winter-training/', children: [] },
    ] },
    { label: 'Bus', href: '/schedules/bus/', children: [] },
  ] },
  { label: 'Volunteers', href: '/volunteers/', children: [
    { label: 'Coaches', href: '', children: [
      { label: 'Become a Coach', href: '/volunteers/coaches/become-coach/', children: [] },
    ] },
  ] },
];

describe('sectionIndexFor', () => {
  it('turns groups and pages with sub-pages into headed blocks, plain pages into a list', () => {
    expect(sectionIndexFor(tree, '/schedules/')).toEqual([
      { heading: 'Game Schedules', links: [{ label: 'Core Games', href: '/schedules/game-schedules/core-games/' }] },
      { heading: 'Training Schedules', href: '/schedules/training-schedules/', links: [{ label: 'Winter', href: '/schedules/training-schedules/winter-training/' }] },
      { heading: null, links: [{ label: 'Bus', href: '/schedules/bus/' }] },
    ]);
  });
  it('lists a page\'s own sub-pages', () => {
    expect(sectionIndexFor(tree, '/schedules/training-schedules/')).toEqual([
      { heading: null, links: [{ label: 'Winter', href: '/schedules/training-schedules/winter-training/' }] },
    ]);
  });
  it('finds a link-less menu group by the URL its pages share', () => {
    expect(sectionIndexFor(tree, '/volunteers/coaches/')).toEqual([
      { heading: null, links: [{ label: 'Become a Coach', href: '/volunteers/coaches/become-coach/' }] },
    ]);
  });
  it('returns nothing for a page with no children', () => {
    expect(sectionIndexFor(tree, '/schedules/bus/')).toEqual([]);
    expect(sectionIndexFor(tree, '/nowhere/')).toEqual([]);
  });
});

function mdFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? mdFiles(p) : p.endsWith('.md') ? [p] : [];
  });
}

describe('empty pages on the real site', () => {
  it('every page with an empty body gets a non-empty list of pages', () => {
    const blank: string[] = [];
    for (const f of mdFiles('src/content/pages')) {
      const text = readFileSync(f, 'utf8');
      const body = text.replace(/^---[\s\S]*?\n---\n/, '').trim();
      if (body) continue;
      const id = f.replace(/^src\/content\/pages\//, '').replace(/\.md$/, '');
      const path = (text.match(/^path:\s*"?([^"\n]*)"?\s*$/m) ?? [])[1] ?? '';
      const url = urlFor(id, path);
      if (sectionIndexFor(nav.items, url).length === 0) blank.push(url);
    }
    expect(blank).toEqual([]);
  });
});
