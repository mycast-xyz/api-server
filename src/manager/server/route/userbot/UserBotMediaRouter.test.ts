import { afterEach, describe, expect, it, vi } from 'vitest';
import express = require('express');
import { Server } from 'http';
import { UserBotMediaRouter, botImagePolicy } from './UserBotMediaRouter';

vi.mock('../AttachmentTraffic', () => ({ sharedUserBucket: () => ({ take: async () => {} }), sharedUploadBucket: () => ({ take: async () => {} }) }));
describe('user-bot API discovery and image upload', () => {
    let server: Server;
    const token = 'mub_' + 'A'.repeat(43);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvXkAAAAASUVORK5CYII=', 'base64');
    async function setup(repository = { authenticateBot: vi.fn(async (value: string) => {
        if (value !== token) throw Object.assign(Error('invalid'), { status: 401 });
        return { id: 'test-bot', owner: 7 };
    }) }, upload = vi.fn(async () => ({ url: 'https://i.imgur.com/example.png', imgurHash: 'example', type: 'image/png', width: 1, height: 1, uploaderIdx: 7, regDate: 0 }))) {
        const app = express(); app.use('/user-bots', new UserBotMediaRouter(repository, { uploadPhotoForUser: upload }).getRouter());
        server = app.listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
        return { base: `http://127.0.0.1:${(server.address() as any).port}/user-bots`, upload, repository };
    }
    afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(r => server.close(() => r())); });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' };
    it('discovery requires bot token and describes live routes, commands and limits', async () => {
        const { base } = await setup();
        expect((await fetch(base + '/capabilities')).status).toBe(401);
        expect((await fetch(base + '/capabilities', { headers: { Authorization: 'Bearer owner-key' } })).status).toBe(401);
        const res = await fetch(base + '/capabilities', { headers }); const data = await res.json();
        expect(res.status).toBe(200); expect(res.headers.get('cache-control')).toBe('no-store');
        expect(data.endpoints.map((e: any) => e.path)).toEqual(['/user-bots/capabilities', '/user-bots/images', '/user-bots/stream']);
        expect(data.imageUploadLimits.maxBytes).toBe(botImagePolicy.maxBytes);
    });
    it('returns only the authenticated bot channel, ignoring requested IDs', async () => {
        const { base } = await setup();
        expect((await fetch(base + '/stream')).status).toBe(401);
        const res = await fetch(base + '/stream?id=other', { headers });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({server: 'rtmp://mycast.xyz/live', streamKey: 'bottestbot'});
    });
    it('uploads binary image using authenticated owner and returns URL without posting chat', async () => {
        const { base, upload, repository } = await setup();
        const res = await fetch(base + '/images', { method: 'POST', headers, body: png });
        expect(res.status).toBe(201); expect(await res.json()).toMatchObject({ url: 'https://i.imgur.com/example.png', mimeType: 'image/png' });
        expect(upload).toHaveBeenCalledWith(7, 'data:image/png;base64,' + png.toString('base64'));
        expect(repository.authenticateBot).toHaveBeenCalledTimes(2);
    });
    it('rejects invalid token before upload and hides provider failures', async () => {
        const { base, upload } = await setup(undefined, vi.fn(async () => { throw Error('secret-provider-key'); }));
        expect((await fetch(base + '/images', { method: 'POST', headers: { ...headers, Authorization: 'Bearer invalid' }, body: png })).status).toBe(401);
        expect(upload).not.toHaveBeenCalled();
        const res = await fetch(base + '/images', { method: 'POST', headers, body: png });
        expect(res.status).toBe(503); expect(await res.text()).not.toContain('secret-provider-key');
    });
    it('rejects unsupported SVG, MIME mismatch, empty data and oversized uploads', async () => {
        const { base, upload } = await setup();
        for (const [mime, body, code] of [['image/svg+xml', '<svg/>', 415], ['image/jpeg', png, 415], ['image/png', '', 400]] as const) {
            expect((await fetch(base + '/images', { method: 'POST', headers: { ...headers, 'Content-Type': mime }, body })).status).toBe(code);
        }
        expect((await fetch(base + '/images', { method: 'POST', headers, body: Buffer.alloc(botImagePolicy.maxBytes + 1) })).status).toBe(413);
        expect(upload).not.toHaveBeenCalled();
    });
    it('revocation during upload prevents external storage', async () => {
        let calls = 0;
        const repository = { authenticateBot: vi.fn(async () => { if (++calls > 1) throw Object.assign(Error('revoked'), { status: 401 }); return { id: 'test-bot', owner: 7 }; }) };
        const { base, upload } = await setup(repository);
        expect((await fetch(base + '/images', { method: 'POST', headers, body: png })).status).toBe(401); expect(upload).not.toHaveBeenCalled();
    });
    it('enforces per-owner quota and releases busy state after failures', async () => {
        const { base, upload } = await setup();
        for (let n = 0; n < 6; n++) expect((await fetch(base + '/images', { method: 'POST', headers, body: png })).status).toBe(201);
        const res = await fetch(base + '/images', { method: 'POST', headers, body: png });
        expect(res.status).toBe(429); expect(res.headers.get('retry-after')).toBe('60'); expect(upload).toHaveBeenCalledTimes(6);
    });
    it('blocks simultaneous uploads from the same owner then frees the slot', async () => {
        let release!: () => void; let entered!: () => void;
        const started = new Promise<void>(r => { entered = r; });
        const gate = new Promise<void>(r => { release = r; });
        const { base } = await setup(undefined, vi.fn(async () => { entered(); await gate; return { url: 'https://i.imgur.com/example.png', imgurHash: 'example', type: 'image/png', width: 1, height: 1, uploaderIdx: 7, regDate: 0 }; }));
        const first = fetch(base + '/images', { method: 'POST', headers, body: png });
        await started;
        try { expect((await fetch(base + '/images', { method: 'POST', headers, body: png })).status).toBe(429); }
        finally { release(); }
        expect((await first).status).toBe(201);
        expect((await fetch(base + '/images', { method: 'POST', headers, body: png })).status).toBe(201);
    });
});
