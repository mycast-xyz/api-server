import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import express = require('express');
import { Server } from 'http';
import { request as httpRequest } from 'http';
import * as fs from 'fs/promises';
import * as path from 'path';
import { tmpdir } from 'os';
import { FileRouter } from './FileRouter';
import { sharedUploadBucket, sharedUserBucket } from '../video/VideoRouter';
vi.mock('../../../../models/user/UserDbManager', () => ({
    UserDbManager: class {
        async getIdx(key: string) {
            return key === 'file-user-a'
                ? 701
                : key === 'file-user-b'
                ? 702
                : -1;
        }
    },
}));
describe('general file attachment API', () => {
    let root: string, router: FileRouter, server: Server, base: string;
    const original = { ...process.env };
    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(tmpdir(), 'mycast-files-'));
        process.env.FILE_DIR = root;
        process.env.FILE_MAX_BYTES = '10000';
        process.env.FILE_STORAGE_BYTES = '50000';
        process.env.FILE_DOWNLOAD_USER_BYTES_PER_SECOND = '32768';
        router = new FileRouter();
        const app = express();
        app.use(express.json({ limit: '16kb' }));
        app.use('/file', router.getRouter());
        server = app.listen(0, '127.0.0.1');
        await new Promise<void>((r) => server.once('listening', r));
        base = 'http://127.0.0.1:' + (server.address() as any).port + '/file';
    });
    afterEach(async () => {
        router?.dispose();
        await new Promise<void>((r) => server.close(() => r()));
        if (
            !path
                .resolve(root)
                .startsWith(path.resolve(tmpdir()) + path.sep + 'mycast-files-')
        )
            throw Error('Invalid cleanup');
        await fs.rm(root, { recursive: true, force: true });
        process.env = { ...original };
    });
    const reserve = (name = '자료.txt', bytes = 5, key = 'file-user-a') =>
        fetch(base + '/uploads', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + key,
            },
            body: JSON.stringify({ name, bytes }),
        });
    async function upload(name = '자료.txt', data = 'hello') {
        const ticket = await (
            await reserve(name, Buffer.byteLength(data))
        ).json();
        const response = await fetch(base + '/uploads/' + ticket.token, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: data,
        });
        expect(response.status).toBe(201);
        return response.json();
    }
    it('requires login and rejects oversized, empty and path-bearing names', async () => {
        expect((await reserve('x', 1, 'invalid')).status).toBe(401);
        expect((await reserve('x', 10001)).status).toBe(413);
        expect((await reserve('x', 0)).status).toBe(413);
        for (const name of ['../x', 'C:\\secret', 'a\r\nb', ''])
            expect((await reserve(name)).status).toBe(400);
    });
    it('preserves bytes and Unicode filename but forces even HTML to download', async () => {
        const info = await upload('문서.html', '<script>alert(1)</script>');
        expect(info.owner).toBeUndefined();
        expect(info.expires - info.created).toBe(3600000);
        const response = await fetch(base + '/' + info.id + '/download');
        expect(response.headers.get('content-type')).toBe(
            'application/octet-stream'
        );
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('content-disposition')).toContain(
            "filename*=UTF-8''%EB"
        );
        expect(response.headers.get('content-disposition')).toMatch(
            /^attachment;/
        );
        expect(await response.text()).toBe('<script>alert(1)</script>');
        const range = await fetch(base + '/' + info.id + '/download', {
            headers: { Range: 'bytes=0-6' },
        });
        expect(range.status).toBe(206);
        expect(await range.text()).toBe('<script');
        const head = await fetch(base + '/' + info.id + '/download', {
            method: 'HEAD',
        });
        expect(head.status).toBe(200);
        expect(head.headers.get('content-length')).toBe(String(info.bytes));
    });
    it('returns metadata and an escaped fallback card without fetching file content', async () => {
        const info = await upload('<report>.zip');
        const metadata = await (
            await fetch(base + '/' + info.id + '/info')
        ).json();
        expect(metadata.name).toBe('<report>.zip');
        expect(metadata.owner).toBeUndefined();
        const response = await fetch(base + '/' + info.id + '/view');
        const html = await response.text();
        expect(html).toContain('&lt;report&gt;.zip');
        expect(html).toContain('href="download"');
        expect(html).not.toContain('<report>');
    });
    it('rejects mismatched bytes, replay and reservation cancellation, then releases quota', async () => {
        const ticket = await (await reserve('one.bin', 4)).json();
        expect((await reserve()).status).toBe(429);
        expect(
            (
                await fetch(base + '/uploads/' + ticket.token, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: 'longer',
                })
            ).status
        ).toBe(413);
        expect(
            (
                await fetch(base + '/uploads/' + ticket.token, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: 'abcd',
                })
            ).status
        ).toBe(410);
        const second = await (await reserve()).json();
        await fetch(base + '/uploads/' + second.token, { method: 'DELETE' });
        expect((await reserve()).status).toBe(201);
    });
    it('only lets the owner cancel a completed attachment and returns 404 afterwards', async () => {
        const info = await upload();
        expect(
            (
                await fetch(base + '/' + info.id, {
                    method: 'DELETE',
                    headers: { Authorization: 'Bearer file-user-b' },
                })
            ).status
        ).toBe(403);
        expect(
            (
                await fetch(base + '/' + info.id, {
                    method: 'DELETE',
                    headers: { Authorization: 'Bearer file-user-a' },
                })
            ).status
        ).toBe(204);
        expect((await fetch(base + '/' + info.id + '/info')).status).toBe(404);
    });
    it('refuses expired data and removes it before admitting further uploads', async () => {
        const info = await upload(),
            file = path.join(root, info.id, 'info.json'),
            record = JSON.parse(await fs.readFile(file, 'utf8'));
        record.expires = Date.now() - 1;
        await fs.writeFile(file, JSON.stringify(record));
        expect((await fetch(base + '/' + info.id + '/download')).status).toBe(
            410
        );
        await reserve();
        await expect(fs.stat(path.join(root, info.id))).rejects.toThrow();
    });
    it('shares rate buckets with videos and keeps reservation quota serialized', async () => {
        expect(sharedUploadBucket(5242880)).toBe(sharedUploadBucket(5242880));
        expect(sharedUserBucket(701, 1048576)).toBe(
            sharedUserBucket(701, 1048576)
        );
        const results = await Promise.all([
            reserve('one', 1),
            reserve('two', 1),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 429]);
    });
    it('enforces total stored-file quota across completed uploads', async () => {
        for (let n = 0; n < 4; n++)
            await upload('large-' + n + '.zip', 'x'.repeat(10000));
        expect((await reserve('next.zip', 10000)).status).toBe(507);
    });
    it('throttles actual HTTP downloads, preserves range errors and frees aborted slots', async () => {
        const id = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
        // Initialize storage, then seed a larger immutable fixture without waiting on upload throttling.
        await upload();
        const dir = path.join(root, id);
        await fs.mkdir(dir);
        await fs.writeFile(path.join(dir, 'blob'), Buffer.alloc(98304, 97));
        await fs.writeFile(
            path.join(dir, 'info.json'),
            JSON.stringify({
                id,
                owner: 701,
                name: 'fixture.bin',
                bytes: 98304,
                created: Date.now(),
                expires: Date.now() + 3600000,
            })
        );
        const url = base + '/' + id + '/download';
        const start = performance.now();
        const response = await fetch(url);
        expect((await response.arrayBuffer()).byteLength).toBe(98304);
        expect(performance.now() - start).toBeGreaterThan(1400);
        const invalid = await fetch(url, {
            headers: { Range: 'bytes=999999-' },
        });
        expect(invalid.status).toBe(416);
        expect(invalid.headers.get('content-range')).toBe('bytes */98304');
        await invalid.arrayBuffer();
        const signal = new AbortController();
        const first = fetch(url, { signal: signal.signal });
        const second = fetch(url, { signal: signal.signal });
        const active = await Promise.all([first, second]);
        expect(active.every((r) => r.status === 200)).toBe(true);
        const excess = await fetch(url);
        expect(excess.status).toBe(429);
        await excess.arrayBuffer();
        signal.abort();
        await Promise.all(active.map((r) => r.arrayBuffer().catch(() => {})));
        await new Promise((r) => setTimeout(r, 50));
        const retry = await fetch(url, { headers: { Range: 'bytes=0-0' } });
        expect(retry.status).toBe(206);
        expect(await retry.text()).toBe('a');
    }, 15000);
    it('removes partial data and releases the user slot after a disconnected upload', async () => {
        const ticket = await (await reserve('partial.bin', 100)).json();
        const request = httpRequest(base + '/uploads/' + ticket.token, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': '100',
            },
        });
        request.on('error', () => {});
        request.write('part');
        for (
            let n = 0;
            n < 100 &&
            (await fs.readdir(path.join(root, 'pending'))).length === 0;
            n++
        )
            await new Promise((r) => setTimeout(r, 10));
        request.destroy();
        for (let n = 0; n < 100; n++) {
            const next = await reserve('retry.bin', 1);
            if (next.status === 201) {
                expect(await fs.readdir(path.join(root, 'pending'))).toEqual(
                    []
                );
                return;
            }
            await new Promise((r) => setTimeout(r, 10));
        }
        throw Error('Disconnected upload kept its reservation');
    });
});
