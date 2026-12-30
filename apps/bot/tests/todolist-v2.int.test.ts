import { createInteractionServer, DiscordRestMessaging, type UploadedAttachment } from '@picket/discord';
import { PostgresKeyedLock } from '@picket/coordination';
import { createDatabase, type DatabaseHandle } from '@picket/persistence';
import { ChannelId, noopLogger, Secret, systemClock } from '@picket/kernel';
import { CreateTodolist, parseItemPayload } from '@picket/todolist';
import { createTestDatabase, createTestKeys, InMemoryInteractionReplies, queryAsAdmin, testI18n, type TestDatabase } from '@picket/testing';
import { buildPipeline, type CompositionOptions } from '../src/composition';
// Historical embeds exist only as fixtures for retirement rejection tests.
import { legacyFixture } from '../../../packages/todolist/tests/legacy-fixture';
import { allComponents, discordMessageServer, type WireMessage } from './discord-message-server';

const CHANNEL = ChannelId.assert('600000000000000081'), GUILD = '700000000000000081';
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `A・item ${i}`).join('\n');
function quantityCategoryList(): string {
  const lines: string[] = ['Note before', '__**Alpha**__'];
  for (let index = 0; index < 70; index++) {
    if (index === 30) lines.push('__Bravo__');
    if (index === 55) lines.push('**__Charlie__**');
    lines.push(`A・Lot ${index + 1} (x${[0, 30, 55].includes(index) ? 3 : 2})`);
  }
  lines.push('Note after');
  return lines.join('\n');
}
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const upload: UploadedAttachment = { id: '800000000000000042', filename: 'same-name.png', size: png.length, contentType: 'image/png', url: 'https://cdn.discordapp.com/ephemeral-attachments/1/2/image.png?hm=synthetic' };
const buttons = (message: WireMessage) => allComponents(message).filter(c => c.type === 2);
const galleries = (message: WireMessage) => allComponents(message).filter(c => c.type === 12);
const galleryFiles = (message: WireMessage) => galleries(message).flatMap(gallery => gallery.items!.map(({ media }) => ({
  id: media.attachment_id!, filename: decodeURIComponent(new URL(media.url).pathname.split('/').at(-1)!),
})));
const bodyText = (message: WireMessage) => message.flags & 32768 ? allComponents(message).find(c => c.id === 3)?.content : message.embeds[0]?.description;

describe('V2 todolists: signed ingress, multipart REST, PostgreSQL, legacy retirement', () => {
  let database: TestDatabase, lockDatabase: DatabaseHandle;
  let discord: Awaited<ReturnType<typeof discordMessageServer>>, messaging: DiscordRestMessaging, options: CompositionOptions;
  const keys = createTestKeys(), replies = new InMemoryInteractionReplies();
  const images = { download: jest.fn(async (_file: UploadedAttachment, _max: number) => ({ filename: 'image.png', bytes: png, contentType: 'image/png' })) };
  let sequence = 0;
  beforeAll(async () => {
    database = await createTestDatabase(); lockDatabase = createDatabase({ connectionString: database.appUrl, maxConnections: 4 });
    discord = await discordMessageServer(CHANNEL);
    messaging = new DiscordRestMessaging(new Secret('synthetic-local-token'), { api: discord.api, retries: 0, globalRequestsPerSecond: 10000 });
    options = { clock: systemClock, guildRetentionDays: 30, i18n: testI18n, discord: { messaging, replies, images }, locks: new PostgresKeyedLock(lockDatabase.db) };
  });
  afterAll(async () => { if (discord) await discord.close(); if (lockDatabase) await lockDatabase.close(); if (database) await database.drop(); });
  beforeEach(() => { discord.messages.clear(); discord.calls.length = 0; discord.control.getLatencyMs = 0; discord.control.failPostAt = 0; replies.replies.length = 0; images.download.mockClear(); });
  const replica = () => {
    // Real replicas have independent REST queues; only PostgreSQL serializes the shared message.
    const receiver = new DiscordRestMessaging(new Secret('synthetic-local-token'), { api: discord.api, retries: 0, globalRequestsPerSecond: 10000 });
    return createInteractionServer({ publicKey: keys.publicKeyHex,
      pipeline: buildPipeline(database.handle.db, noopLogger, { ...options, discord: { messaging: receiver, replies, images } }), replies, logger: noopLogger, clock: systemClock });
  };
  type App = ReturnType<typeof replica>;
  async function post(app: App, value: Record<string, unknown>) {
    const timestamp = String(Math.floor(Date.now() / 1000)), payload = JSON.stringify({
      id: String(950000000000000000n + BigInt(++sequence)), application_id: '800000000000000001', token: 'synthetic-interaction-token', version: 1,
      guild_id: GUILD, channel_id: CHANNEL, locale: 'en-US', app_permissions: String(1024 | 2048 | 16384 | 32768),
      member: { user: { id: '500000000000000001' }, roles: [], permissions: '0' }, ...value,
    });
    const response = await app.inject({ method: 'POST', url: '/interactions', payload, headers: {
      'content-type': 'application/json', 'x-signature-timestamp': timestamp, 'x-signature-ed25519': keys.signRequest(timestamp, payload),
    } });
    expect(response.statusCode).toBe(200); return response.json() as { type: number; data?: Record<string, unknown> };
  }
  async function publish(text: string, withImages = true): Promise<string[]> {
    const existing = new Set(discord.messages.keys()), app = replica();
    const resolved = { [upload.id]: { id: upload.id, filename: upload.filename, url: upload.url, size: upload.size, content_type: upload.contentType } };
    expect(await post(app, { type: 5, data: { custom_id: 'td:1:create_v2', components: [
      { type: 18, component: { type: 4, custom_id: 'content', value: text } },
      ...(withImages ? ['top_image', 'bottom_image'].map(custom_id => ({ type: 18, component: { type: 19, custom_id, values: [upload.id] } })) : []),
    ], ...(withImages ? { resolved: { attachments: resolved } } : {}) } })).toEqual({ type: 5, data: { flags: 64 } });
    await app.close();
    const ids = [...discord.messages.keys()].filter(id => !existing.has(id)); expect(ids.length).toBeGreaterThan(0); return ids;
  }
  const click = (app: App, id: string, customId: string) => post(app, { type: 3, message: { id, channel_id: CHANNEL }, data: { custom_id: customId, component_type: 2 } });
  // Reproduce pre-migration embeds without restoring a production V1 publisher.
  async function legacy(text: string) {
    const create = legacyFixture(messaging), prepared = create.prepare(text, { title: '📋 Todolist', footer: (p, n) => `📋 ${p}/${n}` });
    if (!prepared.ok) throw new Error('Legacy prepare failed');
    const result = await create.publish(CHANNEL, prepared.value); if (!result.ok) throw new Error('Legacy publish failed'); return result.value;
  }

  it('accepts uploads through the modal, sends both images as multipart, and retains them by ID on an ordinary JSON edit', async () => {
    const [id] = await publish(numbered(25)); const initial = discord.messages.get(id!)!;
    expect(buttons(initial)).toHaveLength(25); expect(allComponents(initial)).toHaveLength(35); expect(initial.embeds).toEqual([]);
    expect(initial.attachments).toEqual([]); // Real Discord exposes consumed uploads only on gallery media.
    expect(galleryFiles(initial).map(file => file.filename)).toEqual(['todolist-top.png', 'todolist-bottom.png']);
    expect(discord.calls.find(call => call.method === 'POST')?.files).toBe(2);
    const attachments = galleryFiles(initial), gallery = structuredClone(galleries(initial));
    const app = replica(); expect(await click(app, id!, 'td:1:i0')).toEqual({ type: 6 }); await app.close();
    const updated = discord.messages.get(id!)!;
    expect(bodyText(updated)).toContain('✅・~~item 0~~'); expect(buttons(updated)).toHaveLength(24);
    expect(updated.attachments).toEqual([]); expect(galleryFiles(updated)).toEqual(attachments); expect(galleries(updated)).toEqual(gallery);
    expect(discord.calls.find(call => call.method === 'PATCH')).toMatchObject({ files: 0, body: { attachments: attachments.map(file => ({ id: file.id, filename: file.filename })) } });
    expect(images.download).toHaveBeenCalledTimes(2);
  });

  it('completes one illustrated 25-button message and removes its two attachments with the message', async () => {
    const [id] = await publish(numbered(25));
    const app = replica();
    for (let index = 0; index < 24; index++) expect(await click(app, id!, `td:1:i${index}`)).toEqual({ type: 6 });
    await app.close();
    expect(buttons(discord.messages.get(id!)!)).toHaveLength(1);
    expect(galleryFiles(discord.messages.get(id!)!)).toHaveLength(2);
    const last = replica(); expect(await click(last, id!, 'td:1:i24')).toEqual({ type: 6 }); await last.close();
    expect(discord.messages.has(id!)).toBe(false); expect(replies.contents.at(-1)).toContain('Todolist complete');
  });

  it('accepts an already-open V2 form on another compatible replica', async () => {
    const [id] = await publish('A・a\nB・b');
    expect(discord.messages.get(id!)!.flags).toBe(32768);
    expect(galleryFiles(discord.messages.get(id!)!)).toHaveLength(2);
    const reader = replica(); expect(await click(reader, id!, 'td:1:i0')).toEqual({ type: 6 }); await reader.close();
    expect(bodyText(discord.messages.get(id!)!)).toContain('✅・~~a~~');
  });

  it('rejects retired 25-button embeds without changing their history, alongside working V2 images', async () => {
    const base = numbered(25) + '\n'; const [old] = await legacy(base + 'n'.repeat(3950 - base.length));
    const frozen = structuredClone(discord.messages.get(old!)!); const [fresh] = await publish(numbered(25));
    expect(discord.messages.get(old!)).toEqual(frozen);
    replies.replies.length = 0;
    const app = replica(); for (let index = 0; index < 20; index++) expect(await click(app, old!, `td:1:i${index}`)).toEqual({ type: 6 });
    expect(await click(app, fresh!, 'td:1:i0')).toEqual({ type: 6 }); await app.close();
    expect(discord.messages.get(old!)).toEqual(frozen);
    expect(replies.contents).toEqual(Array(20).fill(testI18n.translator('en').t('todolist.errors.retired')));
    expect(discord.messages.get(fresh!)!.flags).toBe(32768); expect(galleries(discord.messages.get(fresh!)!)).toHaveLength(2);
  });


  it('keeps retired 70-task groups intact while new V2 lists still complete', async () => {
    const ids = await legacy(numbered(70));
    expect(ids.map(id => buttons(discord.messages.get(id)!).length)).toEqual([25, 25, 20]);
    const frozen = ids.map(id => [id, structuredClone(discord.messages.get(id)!)]);
    const [fresh] = await publish('A・new list');
    for (const page of [2, 0, 1]) {
      const app = replica();
      expect(await click(app, ids[page]!, 'td:1:i0')).toEqual({ type: 6 });
      await app.close();
      expect(replies.contents.at(-1)).toBe(testI18n.translator('en').t('todolist.errors.retired'));
      expect(ids.map(id => [id, discord.messages.get(id)])).toEqual(frozen);
    }
    const app = replica();
    expect(await click(app, fresh!, 'td:1:i0')).toEqual({ type: 6 }); await app.close();
    expect(discord.messages.has(fresh!)).toBe(false);
    expect([...discord.messages]).toEqual(frozen);
  });

  it('keeps 70 tasks in 25/25/20 messages, completing pages in order 3/1/2 without moving images', async () => {
    const ids = await publish(numbered(70)); expect(ids.map(id => buttons(discord.messages.get(id)!).length)).toEqual([25, 25, 20]);
    expect(ids.map(id => galleries(discord.messages.get(id)!).length)).toEqual([1, 0, 1]);
    for (const page of [2, 0, 1]) {
      const id = ids[page]!, before = [...discord.messages].filter(([key]) => key !== id).map(([key, value]) => [key, structuredClone(value)]);
      const app = replica(); for (const button of buttons(discord.messages.get(id)!)) expect(await click(app, id, button.custom_id!)).toEqual({ type: 6 });
      await app.close(); expect(discord.messages.has(id)).toBe(false); expect([...discord.messages]).toEqual(before);
      expect(replies.contents.at(-1)).toContain(`${page + 1}/3`);
    }
    expect(discord.messages.size).toBe(0); expect(images.download).toHaveBeenCalledTimes(2);
  });

  it('keeps three concurrent quantity decrements across replicas with real PostgreSQL locks', async () => {
    const [id] = await publish('A・Crates (x3)\nB・Other'); discord.control.getLatencyMs = 20;
    const apps = [replica(), replica(), replica()]; await Promise.all(apps.map(app => click(app, id!, 'td:1:i0'))); await Promise.all(apps.map(app => app.close()));
    expect(bodyText(discord.messages.get(id!)!)).toBe('✅・~~Crates~~\n🇧・Other'); expect(galleries(discord.messages.get(id!)!)).toHaveLength(2);
  });

  it('rejects old 70-task quantities/categories on every page without any PATCH or DELETE', async () => {
    const ids = await legacy(quantityCategoryList());
    const before = structuredClone([...discord.messages]);
    discord.calls.length = 0;
    for (const page of [2, 0, 1]) {
      const app = replica();
      for (const index of [0, buttons(discord.messages.get(ids[page]!)!).length - 1]) {
        expect(await click(app, ids[page]!, `td:1:i${index}`)).toEqual({ type: 6 });
      }
      await app.close();
    }
    expect([...discord.messages]).toEqual(before);
    expect(discord.calls.every(call => call.method === 'GET')).toBe(true);
    expect(replies.contents).toEqual(Array(6).fill(testI18n.translator('en').t('todolist.errors.retired')));
  });

  it('keeps quantities and spanning categories across 70 V2 tasks until pages complete in order 3/1/2', async () => {
    const ids = await publish(quantityCategoryList());
    expect(ids.map(id => buttons(discord.messages.get(id)!).length)).toEqual([25, 25, 20]);
    expect(bodyText(discord.messages.get(ids[1]!)!)!.startsWith('__**Alpha**__')).toBe(true);
    expect(bodyText(discord.messages.get(ids[2]!)!)!.startsWith('__Bravo__')).toBe(true);
    const notes = (text: string) => text.split('\n').filter(line => /^(?:Note |__|\*\*)/u.test(line));
    for (const page of [2, 0, 1]) {
      const id = ids[page]!, initial = structuredClone(discord.messages.get(id)!);
      const others = [...discord.messages].filter(([key]) => key !== id).map(([key, value]) => [key, structuredClone(value)]);
      for (const [index, button] of buttons(initial).entries()) {
        const globalIndex = page * 25 + index, count = [0, 30, 55].includes(globalIndex) ? 3 : 2;
        for (let remaining = count - 1; remaining >= 0; remaining--) {
          const app = replica();
          expect(await click(app, id, button.custom_id!)).toEqual({ type: 6 });
          await app.close(); // Drain the acknowledged deferred mutation before inspecting its result.
          const current = discord.messages.get(id);
          if (current) {
            const suffix = remaining > 0
              ? `・Lot ${globalIndex + 1}${remaining > 1 ? ` (x${remaining})` : ''}`
              : `✅・~~Lot ${globalIndex + 1}~~`;
            expect(bodyText(current)!.split('\n').some(line => line.endsWith(suffix))).toBe(true);
            expect(notes(bodyText(current)!)).toEqual(notes(bodyText(initial)!));
            expect(current.attachments).toEqual(initial.attachments);
            expect(galleries(current)).toEqual(galleries(initial));
          }
          expect([...discord.messages].filter(([key]) => key !== id)).toEqual(others);
        }
      }
      expect(discord.messages.has(id)).toBe(false);
      expect(replies.contents.at(-1)).toContain(`${page + 1}/3`);
    }
    expect(discord.messages.size).toBe(0);
  }, 20_000);

  it('keeps a 4000-character input with a long note, restores continuation links after restart, and cleans every message', async () => {
    const ids = await publish('n'.repeat(3994) + '\nA・one'); expect(ids).toHaveLength(2);
    const owner = ids.find(id => buttons(discord.messages.get(id)!).length)!;
    const button = buttons(discord.messages.get(owner)!)[0]!.custom_id!;
    expect(parseItemPayload(button.split(':').at(-1)!)).toBe(0); expect(button).toContain('.p');
    expect(ids.map(id => bodyText(discord.messages.get(id)!)!.match(/n/gu)?.length ?? 0).reduce((a, b) => a + b, 0)).toBe(3995);
    const restarted = replica(); expect(await click(restarted, owner, button)).toEqual({ type: 6 }); await restarted.close();
    expect(discord.messages.size).toBe(0);
  });

  it('rolls back earlier pages when a later send fails, leaving an unrelated V2 list intact', async () => {
    const [existing] = await publish('A・keep', false); const frozen = structuredClone(discord.messages.get(existing!)!);
    discord.control.failPostAt = discord.control.posts + 3;
    const app = replica(); await post(app, { type: 5, data: { custom_id: 'td:1:create_v2', components: [{ type: 18, component: { type: 4, custom_id: 'content', value: numbered(70) } }] } }); await app.close();
    expect([...discord.messages]).toEqual([[existing, frozen]]); expect(replies.contents.at(-1)).toContain('Something went wrong');
  });

  it('does not store image URLs or list contents in PostgreSQL audit records', async () => {
    await publish('A・Secret synthetic task');
    const records = await queryAsAdmin(database, "SELECT after FROM guild_audit_log WHERE action = 'todolist.created'");
    expect(records.length).toBeGreaterThan(0); expect(JSON.stringify(records)).not.toContain('Secret'); expect(JSON.stringify(records)).not.toContain('synthetic');
    for (const record of records) expect(Object.keys(record.after as object).sort()).toEqual(['channel_id', 'message_ids', 'messages']);
  });
});
