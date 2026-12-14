import { ComponentType, type APIMessage } from 'discord-api-types/v10';
import type { PanelButton, PanelContent, PanelView } from '../application/panel';

/** Read an editable text/gallery/button container. Reject unsupported layouts rather than losing content. */
export function readPanel(message: APIMessage): PanelView | undefined {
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
          const attachment = (message.attachments ?? []).find(file => file.id === media.media.attachment_id || file.url === media.media.url);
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
