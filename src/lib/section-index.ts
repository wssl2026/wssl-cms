import type { NavNode } from './breadcrumb';

export interface IndexLink { label: string; href: string }
/** One block of the index: a banner heading (a menu group or a page with sub-pages) and its links. */
export interface IndexGroup { heading: string | null; href?: string; links: IndexLink[] }

const under = (node: NavNode, url: string): boolean =>
  (node.children ?? []).every((c) => (c.href ? c.href.startsWith(url) : under(c, url)));

function findNode(nodes: NavNode[], url: string): NavNode | null {
  for (const node of nodes) {
    if (node.href === url) return node;
    // A menu group has no link of its own ("Coaches"), but its page exists at the URL its
    // sub-pages share (/volunteers/coaches/).
    if (!node.href && (node.children ?? []).length && under(node, url)) return node;
    const below = findNode(node.children ?? [], url);
    if (below) return below;
  }
  return null;
}

/**
 * The list of pages a section page shows when its body is empty: the page's children in the
 * menu, in menu order. A child that is a menu group, or a page with sub-pages, becomes a
 * banner heading over its own links (as on Game Schedules); plain children are a link list.
 * The old site left these section pages blank ("Schedule content"), and only got away with
 * it because its menu headings opened the dropdown instead of the page.
 */
export function sectionIndexFor(nav: NavNode[], url: string): IndexGroup[] {
  const node = findNode(nav, url);
  if (!node) return [];
  const groups: IndexGroup[] = [];
  let loose: IndexLink[] = [];
  for (const child of node.children ?? []) {
    const sub = (child.children ?? []).filter((s) => s.href).map(({ label, href }) => ({ label, href }));
    if (!child.href || sub.length) {
      if (loose.length) groups.push({ heading: null, links: loose });
      loose = [];
      groups.push({ heading: child.label, ...(child.href ? { href: child.href } : {}), links: sub });
    } else {
      loose.push({ label: child.label, href: child.href });
    }
  }
  if (loose.length) groups.push({ heading: null, links: loose });
  return groups;
}
