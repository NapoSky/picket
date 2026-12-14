import type { APIMessage } from 'discord-api-types/v10';
import { readPanel, readPanelAttachments } from '../src/infrastructure/read-panel';

const uploadId = '1582183909247160331';
const image = (url = `https://cdn.discordapp.com/attachments/1582179954286792795/${uploadId}/todolist%20haut.png?ex=signed`) => ({
  type: 12, id: 5, items: [{ media: { url, attachment_id: uploadId, width: 512, height: 512, content_type: 'image/png' } }],
});
const message = (gallery = image(), attachments: unknown[] = []) => ({
  id: '1582183909817323520', channel_id: '1582179954286792795', flags: 32768, embeds: [], attachments,
  components: [{ type: 17, id: 1, components: [{ type: 10, id: 2, content: '## Todo' }, gallery, { type: 10, id: 3, content: '🇦・Task' }] }],
}) as unknown as APIMessage;

describe('V2 gallery uploads as returned by the real Discord API', () => {
  it('recovers hidden attachment IDs and decoded filenames, and edits using attachment references instead of expiring CDN links', () => {
    const actual = message();
    expect(actual.attachments).toEqual([]);
    expect(readPanelAttachments(actual)).toEqual([{ id: uploadId, filename: 'todolist haut.png' }]);
    expect(readPanel(actual)?.components[1]).toEqual({ kind: 'mediaGallery', id: 5, items: [{ url: 'attachment://todolist haut.png' }] });
  });

  it('retains visible files alongside gallery uploads and deduplicates a file referenced twice', () => {
    const actual = message(image(), [{ id: '1582183900149456997', filename: 'other.png' }]);
    const container = actual.components![0];
    if (container?.type !== 17) throw new Error('Expected container');
    container.components.push(image() as never);
    expect(readPanelAttachments(actual)).toEqual([
      { id: '1582183900149456997', filename: 'other.png' }, { id: uploadId, filename: 'todolist haut.png' },
    ]);
  });

  it('keeps the existing metadata when the file is also present in message.attachments', () => {
    const actual = message(image(), [{ id: uploadId, filename: 'todolist haut.png' }]);
    expect(readPanelAttachments(actual)).toEqual([{ id: uploadId, filename: 'todolist haut.png' }]);
  });

  it('preserves external images without inventing attachment IDs', () => {
    const actual = message({ type: 12, id: 5, items: [{ media: { url: 'https://example.com/image.png' } }] } as ReturnType<typeof image>);
    expect(readPanelAttachments(actual)).toEqual([]);
    expect(readPanel(actual)?.components[1]).toMatchObject({ items: [{ url: 'https://example.com/image.png' }] });
  });

  it.each([
    'not a URL', `https://example.com/attachments/1/${uploadId}/image.png`,
    `https://cdn.discordapp.com/attachments/1/999/image.png`,
    `https://cdn.discordapp.com/attachments/1/${uploadId}/%ZZ.png`,
    `https://cdn.discordapp.com/attachments/1/${uploadId}/bad%2Fname.png`,
  ])('refuses an unreadable uploaded image without allowing a destructive edit: %s', url => {
    const actual = message(image(url));
    expect(readPanelAttachments(actual)).toBeNull();
    expect(readPanel(actual)).toBeUndefined();
  });
});
