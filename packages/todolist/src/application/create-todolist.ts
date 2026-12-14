import { DiscordApiError, type DiscordErrorReason, type MessageView, type Messaging, type PanelContent } from '@picket/discord';
import { err, ok, type ChannelId, type MessageId, type Result } from '@picket/kernel';
import { ITEMS_PER_PAGE, MAX_ITEMS } from '../domain/constants';
import { layoutComponentPages } from '../domain/component-layout';
import type { LayoutError } from '../domain/layout';
import { parseTodolist, type ParseError } from '../domain/parser';
import { openItemIndexes } from '../domain/tick';
import { TODOLIST_COLOR, TODO_COMPONENT, updateComponentPage, withPageImages, type TodolistImages } from './page-view';

export { TODOLIST_COLOR } from './page-view';

/** Text already translated by presentation. */
export interface PageTexts {
  readonly title: string;
  readonly footer: (page: number, total: number) => string;
}

export interface PreparedTodolist {
  readonly pages: readonly MessageView[];
  readonly continuations?: readonly { readonly owner: number; readonly pages: readonly number[] }[];
}

export type PrepareError = ParseError | LayoutError;

export interface PublishFailure {
  readonly reason: DiscordErrorReason;
  /** Pages published before failure; removed on a best-effort basis. */
  readonly rolledBack: number;
}

export class CreateTodolist {
  readonly #messaging: Messaging;

  constructor(messaging: Messaging) {
    this.#messaging = messaging;
  }

  /** Pure and immediate: reject invalid input before any deferred acknowledgement. */
  prepare(text: string, texts: PageTexts): Result<PreparedTodolist, PrepareError> {
    const parsed = parseTodolist(text);
    if (!parsed.ok) return parsed;
    // Include header/footer and every possible strike-through when paginating new V2 lists.
    const overhead = texts.title.length + 3 + Math.max(texts.footer(1, 1).length, texts.footer(MAX_ITEMS * 2, MAX_ITEMS * 2).length);
    if (4000 - overhead - ITEMS_PER_PAGE * 3 < 512) return err({ code: 'too_long_to_render' });
    const pages = layoutComponentPages(parsed.value, 4000 - overhead - ITEMS_PER_PAGE * 3);
    const owners = new Map<number, number[]>();
    pages.forEach((page, index) => {
      if (page.owner === undefined) return;
      const indexes = owners.get(page.owner) ?? [];
      indexes.push(index); owners.set(page.owner, indexes);
    });
    return ok({
      pages: pages.map((page, index) => buildComponentPageView(page.description, texts, index + 1, pages.length, openItemIndexes(page.description))),
      ...(owners.size ? { continuations: [...owners].map(([owner, indexes]) => ({ owner, pages: indexes })) } : {}),
    });
  }

  /** Publish pages in order; on failure remove those already published to avoid a truncated list. */
  async publish(channelId: ChannelId, prepared: PreparedTodolist, images: TodolistImages = {}): Promise<Result<readonly MessageId[], PublishFailure>> {
    const posted: MessageId[] = [];
    const pages = prepared.pages.map((page, index) => withPageImages(page, {
      ...(index === 0 && images.top ? { top: images.top } : {}),
      ...(index === prepared.pages.length - 1 && images.bottom ? { bottom: images.bottom } : {}),
    }));
    const owners = new Set(prepared.continuations?.map(group => group.owner));
    try {
      for (const [index, page] of pages.entries()) {
        // The text continuations may be posted after their owner. Keep its controls disabled until
        // all IDs are known, avoiding a completion race that could leave orphaned note messages.
        const view = owners.has(index) && page.panel ? { ...page, panel: { ...page.panel, components: page.panel.components.map(component => component.kind === 'buttons'
          ? { ...component, buttons: component.buttons.map(button => ({ ...button, disabled: true })) } : component) } } : page;
        posted.push(await this.#messaging.send(channelId, view));
      }
      for (const group of prepared.continuations ?? []) {
        const id = posted[group.owner]!;
        const message = await this.#messaging.fetch(channelId, id);
        const page = pages[group.owner]!;
        const body = page.panel?.components.find(component => component.id === TODO_COMPONENT.tasks);
        if (body?.kind !== 'text') throw new Error('Missing continuation owner');
        await this.#messaging.edit(channelId, id, updateComponentPage(message, body.text, openItemIndexes(body.text), group.pages.map(index => posted[index]!)));
      }
      return ok(posted);
    } catch (error) {
      let rolledBack = 0;
      for (const id of posted) {
        try {
          await this.#messaging.delete(channelId, id);
          rolledBack += 1;
        } catch {
          // Best effort: report publication failure even if an incomplete page cannot be removed.
        }
      }
      if (error instanceof DiscordApiError) return err({ reason: error.reason, rolledBack });
      throw error;
    }
  }
}

function buildComponentPageView(description: string, texts: PageTexts, page: number, total: number, indexes: readonly number[]): MessageView {
  const components: PanelContent[] = [
    { kind: 'text', id: TODO_COMPONENT.title, text: `## ${texts.title}` },
    { kind: 'text', id: TODO_COMPONENT.tasks, text: description },
    ...(total > 1 ? [{ kind: 'text' as const, id: TODO_COMPONENT.footer, text: texts.footer(page, total) }] : []),
  ];
  const view = { embeds: [], buttons: [], panel: { id: TODO_COMPONENT.container, accentColor: TODOLIST_COLOR, components } };
  return updateComponentPage(view, description, indexes);
}
