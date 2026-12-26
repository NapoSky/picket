import { DiscordApiError, toRestMessage, type MessageFile, type MessageView } from '@picket/discord';
import { ChannelId, MessageId } from '@picket/kernel';
import { CreateTodolist, TickTodolistItem, parseItemPayload } from '@picket/todolist';
import { InMemoryKeyedLock, InMemoryMessaging } from '@picket/testing';
import { legacyFixture } from './legacy-fixture';
import { readComponentPage, TODO_COMPONENT } from '../src/application/page-view';

const channel = ChannelId.assert('600000000000000001');
const texts = { title: '📋 Todolist', footer: (page: number, total: number) => `📋 ${page}/${total}` };
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `A・item ${i}`).join('\n');
const image = (name: string): MessageFile => ({ filename: `${name}.png`, contentType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) });
function body(view: MessageView): string {
  const component = view.panel?.components.find(item => item.id === TODO_COMPONENT.tasks);
  if (component?.kind !== 'text') throw new Error('No task body');
  return component.text;
}
const galleries = (view: MessageView) => view.panel?.components.flatMap(item => item.kind === 'mediaGallery' ? item.items.map(media => media.url) : []) ?? [];

function setup(text: string) {
  const messaging = new InMemoryMessaging();
  const create = new CreateTodolist(messaging);
  const prepared = create.prepare(text, texts);
  if (!prepared.ok) throw new Error(JSON.stringify(prepared.error));
  return { messaging, create, prepared: prepared.value, tick: new TickTodolistItem(messaging, new InMemoryKeyedLock()) };
}

describe('Components V2 todolists', () => {
  it.each([25, 26, 70, 100])('keeps %i short tasks in pages of 25 buttons, without legacy payload fields', async count => {
    const h = setup(numbered(count));
    const published = await h.create.publish(channel, h.prepared, { top: image('top'), bottom: image('bottom') });
    expect(published.ok).toBe(true);
    const pages = h.messaging.list(channel);
    expect(pages.map(page => page.buttons.length)).toEqual(count === 25 ? [25] : count === 26 ? [25, 1] : count === 70 ? [25, 25, 20] : [25, 25, 25, 25]);
    expect(pages.flatMap(page => galleries(page.view))).toEqual(['attachment://top.png', 'attachment://bottom.png']);
    expect(galleries(pages[0]!.view)[0]).toBe('attachment://top.png');
    expect(galleries(pages.at(-1)!.view).at(-1)).toBe('attachment://bottom.png');
    for (const page of pages) {
      const wire = toRestMessage(page.view);
      expect(wire.flags).toBe(32768); expect(wire).not.toHaveProperty('embeds'); expect(wire).not.toHaveProperty('content');
      expect(page.buttons.every(button => parseItemPayload(button.customId.split(':').at(-1)!) !== null)).toBe(true);
      expect(wire.allowed_mentions).toEqual({ parse: [] });
    }
  });

  it.each([{ top: image('top') }, { bottom: image('bottom') }, {}])('supports either image independently, or no image', async images => {
    const h = setup('A・a\nB・b'); await h.create.publish(channel, h.prepared, images);
    const page = h.messaging.list(channel)[0]!;
    expect(galleries(page.view).length).toBe(Object.keys(images).length);
    expect(page.view.files?.length ?? 0).toBe(Object.keys(images).length);
  });

  it('retains both attachments, images, title and footer across every update, and deletes at the last click', async () => {
    const h = setup(numbered(25)); await h.create.publish(channel, h.prepared, { top: image('top'), bottom: image('bottom') });
    const id = h.messaging.list(channel)[0]!.id;
    const files = (await h.messaging.fetch(channel, id)).attachments;
    const initial = h.messaging.list(channel)[0]!.view.panel!.components.filter(item => item.id !== TODO_COMPONENT.tasks && item.kind !== 'buttons');
    for (let index = 0; index < 24; index++) {
      expect(await h.tick.execute(channel, id, index)).toEqual({ kind: 'updated' });
      const page = h.messaging.list(channel)[0]!;
      expect(page.view.files).toBeUndefined();
      expect(page.view.attachments).toEqual(files);
      expect(page.view.panel!.components.filter(item => item.id !== TODO_COMPONENT.tasks && item.kind !== 'buttons')).toEqual(initial);
      expect(body(page.view)).toContain(`✅・~~item ${index}~~`);
      expect(() => toRestMessage(page.view)).not.toThrow();
    }
    expect(await h.tick.execute(channel, id, 24)).toEqual({ kind: 'completed', page: 1, total: 1 });
    expect(h.messaging.list(channel)).toEqual([]);
  });

  it('completes 70 tasks in page order 3, 1, 2 without changing other pages or moving images', async () => {
    const h = setup(numbered(70)); const published = await h.create.publish(channel, h.prepared, { top: image('top'), bottom: image('bottom') });
    if (!published.ok) throw new Error('publish failed');
    for (const pageIndex of [2, 0, 1]) {
      const id = published.value[pageIndex]!;
      const before = h.messaging.list(channel).filter(page => page.id !== id).map(page => structuredClone(page));
      const buttons = h.messaging.list(channel).find(page => page.id === id)!.buttons;
      for (let index = buttons.length - 1; index >= 0; index--) {
        expect(await h.tick.execute(channel, id, index)).toEqual(index === 0 ? { kind: 'completed', page: pageIndex + 1, total: 3 } : { kind: 'updated' });
        expect(h.messaging.list(channel).filter(page => page.id !== id)).toEqual(before);
      }
    }
    expect(h.messaging.list(channel)).toEqual([]);
  });

  it('preserves simultaneous quantities and stale-button detection with images', async () => {
    const h = setup('A・Crates (x3)\nB・Other'); await h.create.publish(channel, h.prepared, { top: image('top') });
    h.messaging.latencyMs = 10;
    const id = h.messaging.list(channel)[0]!.id;
    expect(await Promise.all([0, 1, 2].map(() => h.tick.execute(channel, id, 0)))).toEqual(Array(3).fill({ kind: 'updated' }));
    expect(body(h.messaging.list(channel)[0]!.view)).toBe('✅・~~Crates~~\n🇧・Other');
    expect(galleries(h.messaging.list(channel)[0]!.view)).toEqual(['attachment://top.png']);
    expect(await h.tick.execute(channel, id, 0)).toEqual({ kind: 'already_done' });
  });

  it.each(['prefix', 'suffix', 'between'] as const)('splits a 4000-character input with a long %s note and removes continuations with their owner', async location => {
    const start = location === 'prefix' ? '' : 'A・one\n';
    const end = location === 'suffix' ? '' : '\nB・two';
    const note = '🦊'.repeat(Math.floor((4000 - start.length - end.length) / 2));
    const h = setup(start + note + end);
    expect(h.prepared.pages.length).toBeGreaterThan(1);
    expect(h.prepared.pages.map(body).join('').match(/🦊/gu)).toHaveLength(note.length / 2);
    for (const page of h.prepared.pages) expect(() => toRestMessage(page)).not.toThrow();
    const result = await h.create.publish(channel, h.prepared, { top: image('top'), bottom: image('bottom') });
    if (!result.ok) throw new Error('publish failed');
    expect(galleries(h.messaging.list(channel)[0]!.view)[0]).toBe('attachment://top.png');
    expect(galleries(h.messaging.list(channel).at(-1)!.view).at(-1)).toBe('attachment://bottom.png');
    const ownerIds = h.messaging.list(channel).filter(page => page.buttons.length > 0).map(page => page.id);
    for (const id of ownerIds) {
      const buttons = h.messaging.list(channel).find(page => page.id === id)!.buttons;
      const state = readComponentPage(await h.messaging.fetch(channel, id));
      expect(state).not.toBeNull();
      for (const button of buttons) {
        expect(button.customId.length).toBeLessThanOrEqual(100);
        const index = parseItemPayload(button.customId.split(':').at(-1)!)!;
        const outcome = await h.tick.execute(channel, id, index);
        expect(['updated', 'completed']).toContain(outcome.kind);
      }
      for (const linkedId of state!.linkedPages) expect(h.messaging.list(channel).some(page => page.id === linkedId)).toBe(false);
    }
    expect(h.messaging.list(channel)).toEqual([]);
  });

  it('keeps the completion button available if a continuation deletion fails, allowing a safe retry', async () => {
    const h = setup('n'.repeat(3990) + '\nA・one'); await h.create.publish(channel, h.prepared);
    const owner = h.messaging.list(channel).find(page => page.buttons.length)!;
    h.messaging.failNext('delete', 'unavailable');
    expect(await h.tick.execute(channel, owner.id, 0)).toEqual({ kind: 'discord_error', reason: 'unavailable' });
    expect(h.messaging.list(channel).find(page => page.id === owner.id)?.buttons).toHaveLength(1);
    expect((await h.tick.execute(channel, owner.id, 0)).kind).toBe('completed');
    expect(h.messaging.list(channel)).toEqual([]);
  });

  it('tolerates a continuation already deleted manually', async () => {
    const h = setup('A・one\n' + 'n'.repeat(3990)); await h.create.publish(channel, h.prepared);
    const owner = h.messaging.list(channel).find(page => page.buttons.length)!;
    const state = readComponentPage(await h.messaging.fetch(channel, owner.id))!;
    expect(state.linkedPages).toHaveLength(1);
    h.messaging.remove(channel, state.linkedPages[0]!);
    expect((await h.tick.execute(channel, owner.id, 0)).kind).toBe('completed');
    expect(h.messaging.list(channel)).toEqual([]);
  });

  it('does not turn a task-like marker inside a split note into another task', async () => {
    const sample = setup('n'.repeat(3990) + '\nA・real');
    const splitAt = body(sample.prepared.pages[0]!).length;
    const h = setup('n'.repeat(splitAt) + '🇦・not a task\nA・real');
    await h.create.publish(channel, h.prepared);
    const pages = h.messaging.list(channel);
    expect(pages.reduce((total, page) => total + page.buttons.length, 0)).toBe(1);
    expect(pages.map(page => body(page.view)).join('')).toContain('🇦・not a task');
    for (const page of pages) expect(() => toRestMessage(page.view)).not.toThrow();
    const owner = pages.find(page => page.buttons.length)!;
    expect((await h.tick.execute(channel, owner.id, 0)).kind).toBe('completed');
    expect(h.messaging.list(channel)).toEqual([]);
  });

  it('retains task order and all note characters across layouts near the 4000-character input limit', () => {
    for (const count of [1, 2, 10, 25, 70]) for (const location of ['prefix', 'middle', 'suffix']) {
      const tasks = Array.from({ length: count }, (_, i) => `A・job-${i}`);
      const category = '__Category__';
      const raw = [category, ...tasks];
      const note = 'x'.repeat(4000 - raw.join('\n').length - 1);
      raw.splice(location === 'prefix' ? 0 : location === 'middle' ? Math.ceil(raw.length / 2) : raw.length, 0, note);
      const h = setup(raw.join('\n'));
      const descriptions = h.prepared.pages.map(body);
      expect(descriptions.join('').match(/x/gu)?.length ?? 0).toBe(note.length);
      expect(descriptions.flatMap(text => [...text.matchAll(/job-\d+/gu)].map(match => match[0])))
        .toEqual(tasks.map((_, i) => `job-${i}`));
      for (const page of h.prepared.pages) expect(() => toRestMessage(page)).not.toThrow();
    }
  });

  it('rolls back the entire publication if enabling a continuation owner fails', async () => {
    const h = setup('n'.repeat(3990) + '\nA・one'); h.messaging.failNext('edit', 'unavailable');
    const result = await h.create.publish(channel, h.prepared);
    expect(result).toEqual({ ok: false, error: { reason: 'unavailable', rolledBack: 2 } });
    expect(h.messaging.list(channel)).toEqual([]);
  });

  it('keeps long retired V1 messages unchanged when their buttons are clicked', async () => {
    const h = setup('A・new');
    const legacy = legacyFixture(h.messaging);
    const base = numbered(25) + '\n'; const prepared = legacy.prepare(base + 'n'.repeat(3950 - base.length), texts);
    if (!prepared.ok) throw new Error('prepare failed');
    const result = await legacy.publish(channel, prepared.value); if (!result.ok) throw new Error('publish failed');
    const before = structuredClone(h.messaging.list(channel));
    h.messaging.calls.length = 0;
    for (let i = 0; i < 20; i++) expect((await h.tick.execute(channel, result.value[0]!, i)).kind).toBe('retired');
    const page = h.messaging.list(channel)[0]!;
    expect(h.messaging.list(channel)).toEqual(before);
    expect(h.messaging.calls.every(call => call === `fetch:${page.id}`)).toBe(true);
    expect(page.view.panel).toBeUndefined(); expect(page.description.length).toBe(3975);
    expect(() => toRestMessage(page.view)).not.toThrow();
  });

  it('refuses malformed V2 content without converting it into a legacy message', async () => {
    const h = setup('A・a'); const id = await h.messaging.send(channel, { embeds: [], buttons: [], panel: { components: [{ kind: 'text', text: 'not a todolist' }] } });
    expect(await h.tick.execute(channel, id, 0)).toEqual({ kind: 'unreadable' });
  });
});
