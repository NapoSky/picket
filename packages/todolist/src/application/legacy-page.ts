import type { ButtonView, MessageView, StoredMessage } from '@picket/discord';
import type { PageState } from './page-view';
import { letterEmoji } from '../domain/constants';
import { itemCustomId } from './custom-ids';

/**
 * TEMPORARY V1 COMPATIBILITY — target retirement: 2027-01-01, after the announced deadline.
 * Only reading and updating already-published legacy embeds belongs here. Remove this file and the marked branch in
 * TickTodolistItem together, replacing it with an explicit "recreate this list" reply.
 * Keep td:1 IDs, the common parser/tick grammar, per-message locks, V2 attachment retention and
 * continuation cleanup: these are shared or V2 functionality, not V1 compatibility.
 */
export function readLegacyPage(message: StoredMessage): PageState | null {
  const embed = message.embeds[0];
  return embed?.description ? { ...embed, description: embed.description, linkedPages: [] } : null;
}

export function updateLegacyPage(state: PageState, description: string, buttons: readonly ButtonView[]): MessageView {
  return { embeds: [{
    ...(state.title !== null ? { title: state.title } : {}), description,
    ...(state.footer !== null ? { footer: state.footer } : {}),
    ...(state.color !== null ? { color: state.color } : {}),
  }], buttons };
}

export function itemButtons(openIndexes: readonly number[]): readonly ButtonView[] {
  return openIndexes.map((index) => ({ customId: itemCustomId(index), emoji: letterEmoji(index) }));
}
