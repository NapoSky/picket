import { ComponentType, type APIMessage } from 'discord-api-types/v10';
import type { PanelButton, PanelContent, PanelView } from '../application/panel';
import type { RetainedAttachment } from '../application/messaging';

/** Discord removes gallery uploads from message.attachments and exposes them on media.attachment_id. */
export function readPanelAttachments(message: APIMessage): readonly RetainedAttachment[] | null {
  const files = new Map((message.attachments ?? []).map(file => [file.id, { id: file.id, filename: file.filename }]));
  for (const container of message.components ?? []) {
    if (container.type !== ComponentType.Container) continue;
    for (const component of container.components) {
      if (component.type !== ComponentType.MediaGallery) continue;
      for (const { media } of component.items) {
        if (!media.attachment_id || files.has(media.attachment_id)) continue;
        try {
          const url = new URL(media.url);
          const path = /^\/attachments\/\d+\/(\d+)\/([^/]+)$/u.exec(url.pathname);
          if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) ||
            !path || path[1] !== media.attachment_id) return null;
          const filename = decodeURIComponent(path[2]!);
          if (!filename || /[/\\\u0000-\u001f]/u.test(filename)) return null;
          files.set(media.attachment_id, { id: media.attachment_id, filename });
        } catch { return null; }
      }
    }
  }
  return [...files.values()];
}

/** Read an editable text/gallery/button container. Reject unsupported layouts rather than losing content. */
export function readPanel(message: APIMessage, files = readPanelAttachments(message)): PanelView | undefined {
  if (files === null) return undefined;
  if (message.components?.length !== 1) return undefined;
  const container = message.components[0];
  if (container?.type !== ComponentType.Container) return undefined;
  const components: PanelContent[] = [];
  for (const item of container.components) {
    const identity = item.id === undefined ? {} : { id: item.id };
    switch (item.type) {
      case ComponentType.TextDisplay:
        components.push({ kind: 'text', text: item.content, ...identity });
        break;
      case ComponentType.MediaGallery:
        components.push({ kind: 'mediaGallery', ...identity, items: item.items.map(media => {
          const attachment = files.find(file => file.id === media.media.attachment_id) ??
            (message.attachments ?? []).find(file => file.url === media.media.url);
          return {
            url: attachment ? `attachment://${attachment.filename}` : media.media.url,
            ...(media.description ? { description: media.description } : {}),
            ...(media.spoiler !== undefined ? { spoiler: media.spoiler } : {}),
          };
        }) });
        break;
      case ComponentType.Separator:
        components.push({ kind: 'separator', ...identity });
        break;
      case ComponentType.ActionRow: {
        const buttons: PanelButton[] = [];
        for (const button of item.components) {
          if (button.type !== ComponentType.Button || !('custom_id' in button) || button.emoji?.id) return undefined;
          const style = ({ 1: 'primary', 2: 'secondary', 3: 'success', 4: 'danger' } as const)[button.style];
          if (!style) return undefined;
          buttons.push({ kind: 'button', customId: button.custom_id, label: button.label ?? '', style,
            ...(button.emoji?.name ? { emoji: button.emoji.name } : {}),
            ...(button.disabled !== undefined ? { disabled: button.disabled } : {}),
          });
        }
        components.push({ kind: 'buttons', buttons, ...identity });
        break;
      }
      default: return undefined;
    }
  }
  return { ...(container.id !== undefined ? { id: container.id } : {}), ...(container.accent_color !== undefined && container.accent_color !== null ? { accentColor: container.accent_color } : {}), components };
}
