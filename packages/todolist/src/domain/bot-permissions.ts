const VIEW_CHANNEL = 1n << 10n;
const SEND_MESSAGES = 1n << 11n;
const EMBED_LINKS = 1n << 14n;
const SEND_MESSAGES_IN_THREADS = 1n << 38n;
const ADMINISTRATOR = 1n << 3n;

export type BotPermission = 'view_channel' | 'send_messages' | 'embed_links' | 'attach_files';

/**
 * Bot permissions missing to publish a todolist in the interaction channel (`app_permissions`). If `null`
 * (not provided by Discord), attempt the request and explain any API error.
 */
export function missingBotPermissions(appPermissions: bigint | null, withFiles = false): readonly BotPermission[] {
  if (appPermissions === null || (appPermissions & ADMINISTRATOR) !== 0n) return [];
  const has = (bit: bigint): boolean => (appPermissions & bit) !== 0n;
  const missing: BotPermission[] = [];
  if (!has(VIEW_CHANNEL)) missing.push('view_channel');
  // In a thread, Send Messages in Threads is the relevant permission.
  if (!has(SEND_MESSAGES) && !has(SEND_MESSAGES_IN_THREADS)) missing.push('send_messages');
  if (!has(EMBED_LINKS)) missing.push('embed_links');
  if (withFiles && !has(1n << 15n)) missing.push('attach_files');
  return missing;
}
