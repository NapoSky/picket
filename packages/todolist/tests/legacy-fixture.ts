import type { Messaging } from '@picket/discord';
import { ok } from '@picket/kernel';
import { CreateTodolist, layoutPages, letterEmoji, itemCustomId, openItemIndexes, parseTodolist, type PageTexts, type PreparedTodolist, type PrepareError } from '@picket/todolist';
import type { Result } from '@picket/kernel';

/** TEMPORARY V1 fixtures: only reproduce historical messages; keep for future retirement-reply tests. */
export function legacyFixture(messaging: Messaging) {
  const publisher = new CreateTodolist(messaging);
  return {
    prepare(text: string, texts: PageTexts): Result<PreparedTodolist, PrepareError> {
      const parsed = parseTodolist(text); if (!parsed.ok) return parsed;
      const layout = layoutPages(parsed.value, { soft: 3800, hard: 4020 }); if (!layout.ok) return layout;
      return ok({ pages: layout.value.map((page, index) => ({
        embeds: [{ title: texts.title, description: page.description, color: 0x5865f2,
          ...(layout.value.length > 1 ? { footer: texts.footer(index + 1, layout.value.length) } : {}),
        }],
        buttons: openItemIndexes(page.description).map(item => ({ customId: itemCustomId(item), emoji: letterEmoji(item) })),
      })) });
    },
    publish: publisher.publish.bind(publisher),
  };
}
