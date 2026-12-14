import { ITEMS_PER_PAGE, ITEM_SEPARATOR, letterEmoji } from './constants';
import { layoutPages, renderItem, type Page } from './layout';
import type { Todolist } from './parser';

export interface ComponentPage extends Page {
  /** Text-only continuations are removed with this task page, never left orphaned. */
  readonly owner?: number;
}

/** Use the familiar layout first. Only oversized notes require text-only continuation messages. */
export function layoutComponentPages(list: Todolist, budget: number): readonly ComponentPage[] {
  const normal = layoutPages(list, { soft: Math.min(3800, budget), hard: budget });
  if (normal.ok) return normal.value;

  const pages: { lines: string[]; items: number }[] = [{ lines: [], items: 0 }];
  let category: string | null = null;
  const current = () => pages[pages.length - 1]!;
  const length = () => current().lines.join('\n').length;
  const next = () => { pages.push({ lines: [], items: 0 }); };
  const room = () => budget - length() - (current().lines.length ? 1 : 0);

  for (const line of list.lines) {
    if (line.kind === 'item') {
      const text = renderItem(line.item);
      const rendered = () => `${letterEmoji(current().items)}${ITEM_SEPARATOR}${text}`;
      if (current().items >= ITEMS_PER_PAGE || rendered().length > room()) {
        next();
        if (category) current().lines.push(category);
      }
      current().lines.push(rendered());
      current().items++;
      continue;
    }
    if (line.kind === 'category') category = line.raw;
    let remaining = line.raw;
    // Keep an empty input line as a line; only page-edge blanks are trimmed below.
    if (remaining === '') {
      if (room() < 0) next();
      current().lines.push('');
    }
    while (remaining.length) {
      // A split free-text line can begin with a marker that was originally in the middle of a note.
      // Keep that fragment visually identical without turning it into a phantom task on the next page.
      const shield = /^\p{Regional_Indicator}・/u.test(remaining) ? '\u200b' : '';
      if (room() <= shield.length) next();
      let end = Math.min(room() - shield.length, remaining.length);
      // Do not divide a Unicode surrogate pair between two messages.
      if (end < remaining.length && /[\uD800-\uDBFF]/u.test(remaining[end - 1]!)) end--;
      if (end === 0) { next(); continue; }
      current().lines.push(shield + remaining.slice(0, end));
      remaining = remaining.slice(end);
      if (remaining.length) next();
    }
  }

  const result = pages.map(page => ({ description: page.lines.join('\n').replace(/^\n+|\n+$/gu, ''), itemCount: page.items }))
    .filter(page => page.description.length > 0);
  return result.map((page, index) => {
    if (page.itemCount) return page;
    const following = result.findIndex((candidate, position) => position > index && candidate.itemCount > 0);
    const preceding = result.slice(0, index).findLastIndex(candidate => candidate.itemCount > 0);
    const owner = following >= 0 ? following : preceding;
    if (owner < 0) throw new Error('Continuation without a task page');
    return { ...page, owner };
  });
}
