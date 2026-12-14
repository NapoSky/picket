import type { MessageFile, MessageView, PanelContent, StoredMessage } from '@picket/discord';
import type { MessageId } from '@picket/kernel';
import { itemCustomId, parseLinkedPages } from './custom-ids';
import { letterEmoji } from '../domain/constants';

export const TODOLIST_COLOR = 0x5865f2;

/** Persisted V2 identities: never renumber these when adding presentation components. */
export const TODO_COMPONENT = { container: 1, title: 2, tasks: 3, footer: 4, top: 5, bottom: 6 } as const;

export interface PageState {
  readonly title: string | null;
  readonly description: string;
  readonly footer: string | null;
  readonly color: number | null;
  readonly linkedPages: readonly MessageId[];
}

export function readComponentPage(message: StoredMessage): PageState | null {
  const panel = message.panel;
  if (panel?.id !== TODO_COMPONENT.container) return null;
  const text = (id: number) => {
    const item = panel.components.find(component => component.id === id);
    return item?.kind === 'text' ? item.text : null;
  };
  const description = text(TODO_COMPONENT.tasks);
  if (!description) return null;
  const buttons = panel.components.flatMap(component => component.kind === 'buttons' ? component.buttons : []);
  const links = buttons.map(button => parseLinkedPages(button.customId));
  if (links.some(link => link === null) || links.some(link => JSON.stringify(link) !== JSON.stringify(links[0]))) return null;
  const title = text(TODO_COMPONENT.title);
  return { title: title?.startsWith('## ') ? title.slice(3) : title, description, footer: text(TODO_COMPONENT.footer), color: panel.accentColor ?? null, linkedPages: links[0] ?? [] };
}

/** Replace only task text and rows. Titles, galleries, footer and retained files survive every click. */
export function updateComponentPage(message: Pick<StoredMessage, 'panel' | 'attachments'>, description: string, indexes: readonly number[], linkedPages: readonly MessageId[] = [], disabled = false): MessageView {
  if (!message.panel) throw new Error('Missing component page');
  const content: PanelContent[] = message.panel.components.filter(component => component.kind !== 'buttons')
    .map(component => component.id === TODO_COMPONENT.tasks ? { kind: 'text', id: TODO_COMPONENT.tasks, text: description } : component);
  for (let i = 0; i < indexes.length; i += 5) content.push({ kind: 'buttons', buttons: indexes.slice(i, i + 5).map(index => ({
    kind: 'button', customId: itemCustomId(index, linkedPages), label: '', emoji: letterEmoji(index), ...(disabled ? { disabled: true } : {}),
  })) });
  return { embeds: [], buttons: [], panel: { ...message.panel, components: content }, ...(message.attachments ? { attachments: message.attachments } : {}) };
}

export interface TodolistImages { readonly top?: MessageFile; readonly bottom?: MessageFile }

export function withPageImages(view: MessageView, images: TodolistImages): MessageView {
  if (!view.panel) return view;
  const content: PanelContent[] = [];
  const files: MessageFile[] = [];
  for (const item of view.panel.components) {
    content.push(item);
    if (item.id === TODO_COMPONENT.title && images.top) {
      files.push(images.top);
      content.push({ kind: 'mediaGallery', id: TODO_COMPONENT.top, items: [{ url: `attachment://${images.top.filename}` }] });
    }
    if (item.id === TODO_COMPONENT.tasks && images.bottom) {
      files.push(images.bottom);
      content.push({ kind: 'mediaGallery', id: TODO_COMPONENT.bottom, items: [{ url: `attachment://${images.bottom.filename}` }] });
    }
  }
  return { ...view, panel: { ...view.panel, components: content }, ...(files.length ? { files } : {}) };
}
