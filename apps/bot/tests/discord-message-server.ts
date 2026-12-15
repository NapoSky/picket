import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export interface WireComponent {
  type: number; id?: number; content?: string; custom_id?: string; disabled?: boolean;
  components?: WireComponent[]; items?: { media: { url: string; attachment_id?: string } }[];
}
interface Attachment { id: string; filename: string; url: string; size: number; content_type: string }
export interface WireMessage {
  id: string; channel_id: string; flags: number;
  embeds: { title?: string; description?: string; footer?: { text: string }; color?: number }[];
  components: WireComponent[]; attachments: Attachment[];
}
type Write = Partial<Omit<WireMessage, 'attachments'>> & { attachments?: { id: string | number; filename: string }[]; allowed_mentions?: { parse: string[] } };

export function allComponents(parent: { components?: WireComponent[] }): WireComponent[] {
  return (parent.components ?? []).flatMap(component => [component, ...allComponents(component)]);
}

/** Local Discord contract fixture: real multipart transport, file retention and V2 flags; no external API. */
export async function discordMessageServer(channel: string) {
  const messages = new Map<string, WireMessage>();
  // Uploaded media belongs to the message even when Discord hides it from message.attachments.
  const messageFiles = new Map<string, Attachment[]>();
  const calls: { method: string; id: string | undefined; body: Write; files: number }[] = [];
  const control = { getLatencyMs: 0, failPostAt: 0, posts: 0 };
  let serial = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => { void (async () => {
      const answer = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
      const match = /^\/api\/v10\/channels\/\d+\/messages(?:\/(\d+))?$/u.exec(request.url ?? '');
      if (!match) { answer(404, { code: 10003 }); return; }
      const raw = Buffer.concat(chunks), uploads: { filename: string; bytes: Buffer; contentType: string }[] = [];
      let body: Write = {};
      const boundary = /boundary=(?:"([^"]+)"|([^;]+))/u.exec(request.headers['content-type'] ?? '');
      if (boundary) {
        for (const part of raw.toString('latin1').split(`--${boundary[1] ?? boundary[2]}`)) {
          const end = part.indexOf('\r\n\r\n'); if (end < 0) continue;
          const header = part.slice(0, end), bytes = Buffer.from(part.slice(end + 4, -2), 'latin1');
          if (/name="payload_json"/u.test(header)) body = JSON.parse(bytes.toString('utf8')) as Write;
          const filename = /filename="([^"]+)"/u.exec(header)?.[1];
          if (filename) uploads.push({ filename, bytes, contentType: /Content-Type:\s*([^\r\n]+)/iu.exec(header)?.[1] ?? '' });
        }
      } else if (raw.length) body = JSON.parse(raw.toString('utf8')) as Write;
      const id = match[1], method = request.method ?? '';
      calls.push({ method, id, body: structuredClone(body), files: uploads.length });
      if (method === 'GET') {
        const current = messages.get(id!); const snapshot = current ? structuredClone(current) : null;
        if (control.getLatencyMs) await sleep(control.getLatencyMs);
        answer(snapshot ? 200 : 404, snapshot ?? { code: 10008 }); return;
      }
      if (method === 'DELETE') { const existed = messages.delete(id!); messageFiles.delete(id!); answer(existed ? 200 : 404, existed ? {} : { code: 10008 }); return; }
      if (method === 'POST' && ++control.posts === control.failPostAt) { answer(503, { message: 'injected outage' }); return; }
      const current = id ? messages.get(id) : undefined;
      if (method === 'PATCH' && !current) { answer(404, { code: 10008 }); return; }
      try {
        assert.deepEqual(body.allowed_mentions, { parse: [] });
        const components = allComponents(body), v2 = ((body.flags ?? 0) & 32768) !== 0;
        assert(components.filter(c => c.type === 2).length <= 25);
        assert(components.filter(c => c.type === 1).every(row => row.components!.length <= 5));
        if (v2) {
          assert(!('embeds' in body)); assert(components.length <= 40);
          assert(components.filter(c => c.type === 10).reduce((n, c) => n + c.content!.length, 0) <= 4000);
        }
        if (current?.flags && (current.flags & 32768)) assert(v2, 'V2 flag cannot be removed');
        const createdId = id ?? String(900000000000000000n + BigInt(++serial));
        const existingFiles = id ? messageFiles.get(id) ?? [] : [];
        const retained = body.attachments === undefined ? existingFiles : body.attachments.filter(a => typeof a.id === 'string').map(a => {
          const existing = existingFiles.find(file => file.id === a.id); assert(existing, 'Unknown retained attachment'); return existing;
        });
        const attached = uploads.map((file, index) => ({
          id: `${createdId}${index}`, filename: file.filename, size: file.bytes.length, content_type: file.contentType,
          url: `https://cdn.discordapp.com/attachments/${channel}/${createdId}${index}/${file.filename}?hm=synthetic`,
        }));
        const files = [...retained, ...attached], used = new Set<string>();
        const next: WireMessage = { id: createdId, channel_id: channel, flags: current?.flags ?? 0, embeds: current?.embeds ?? [], components: current?.components ?? [], ...body, attachments: [] };
        for (const component of allComponents(next)) for (const item of component.items ?? []) {
          if (!item.media.url.startsWith('attachment://')) continue;
          const file = files.find(a => a.filename === item.media.url.slice('attachment://'.length));
          assert(file, 'Referenced attachment must exist'); item.media = { url: file.url, attachment_id: file.id };
          used.add(file.id);
        }
        next.attachments = files.filter(file => !used.has(file.id));
        messageFiles.set(createdId, files);
        messages.set(createdId, next); answer(200, next);
      } catch (error) { answer(400, { code: 50035, message: String(error) }); }
    })().catch(error => { response.writeHead(500); response.end(JSON.stringify({ message: String(error) })); }); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { messages, calls, control, api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
