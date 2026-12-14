import { decodeCustomId, encodeCustomId } from '@picket/discord';
import { MessageId } from '@picket/kernel';

export const TODOLIST_NAMESPACE = 'td';
export const TODOLIST_VERSION = 1;
// TEMPORARY V1: payload of an old already-open modal; remove with its dedicated compatibility tests.
// Do not remove the td:1 protocol above: V2 task buttons and forms still use it.
export const CREATE_MODAL_PAYLOAD = 'create';
export const CREATE_V2_MODAL_PAYLOAD = 'create_v2';
export const CONTENT_FIELD_ID = 'content';
export const TOP_IMAGE_FIELD_ID = 'top_image';
export const BOTTOM_IMAGE_FIELD_ID = 'bottom_image';

const ITEM_PAYLOAD = /^i(\d{1,2})(?:\.p(\d{15,25}(?:_\d{15,25})*))?$/;
const MAX_LETTER_INDEX = 25;

/** One `custom_id` format, without a page or entered letter: `td:1:i<item index on the page>`. */
// `td:1` is the interaction protocol, NOT the legacy embed version. Keep it when retiring V1 embeds.
export const itemCustomId = (index: number, linkedPages: readonly MessageId[] = []): string =>
  encodeCustomId(TODOLIST_NAMESPACE, TODOLIST_VERSION, `i${index}${linkedPages.length ? `.p${linkedPages.join('_')}` : ''}`);

export function parseItemPayload(payload: string): number | null {
  const match = ITEM_PAYLOAD.exec(payload);
  if (!match) return null;
  if (match[2]?.split('_').some(id => !MessageId.parse(id).ok)) return null;
  const index = Number(match[1]);
  return index <= MAX_LETTER_INDEX ? index : null;
}

/** Continuation references live on every remaining button, so they survive progress and restarts. */
export function parseLinkedPages(customId: string): readonly MessageId[] | null {
  const decoded = decodeCustomId(customId);
  if (decoded?.namespace !== TODOLIST_NAMESPACE || decoded.version !== TODOLIST_VERSION || parseItemPayload(decoded.payload) === null) return null;
  const ids = ITEM_PAYLOAD.exec(decoded.payload)?.[2]?.split('_') ?? [];
  return ids.map(id => MessageId.assert(id));
}

export const createModalCustomId = (): string =>
  encodeCustomId(TODOLIST_NAMESPACE, TODOLIST_VERSION, CREATE_V2_MODAL_PAYLOAD);
