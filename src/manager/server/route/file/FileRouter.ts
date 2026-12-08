import { Request, Response } from 'express';
import * as fs from 'fs/promises';
import * as path from 'path';
import { randomBytes, randomUUID } from 'crypto';
import { BaseRouter } from '../BaseRouter';
import { UserDbManager } from '../../../../models/user/UserDbManager';
import {
    sharedUploadBucket,
    sharedUserBucket,
    sharedDownloadBucket,
    traffic,
} from '../AttachmentTraffic';
import { createReadStream } from 'fs';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';

const activeDownloads = new Map<string, number>();
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type StoredFile = {
    id: string;
    owner: number;
    name: string;
    bytes: number;
    created: number;
    expires: number;
};
type Ticket = {
    owner: number;
    name: string;
    bytes: number;
    expires: number;
    receiving: boolean;
};
const setting = (name: string, fallback: number) => {
    const n = Number(process.env[name] ?? fallback);
    if (!Number.isSafeInteger(n) || n < 1)
        throw Error('Invalid file setting: ' + name);
    return n;
};
export const filePolicy = () => ({
    maxBytes: setting('FILE_MAX_BYTES', 250 * 1048576),
    userBytesPerSecond: setting('FILE_USER_BYTES_PER_SECOND', 1048576),
    totalBytesPerSecond: setting(
        'UPLOAD_TOTAL_BYTES_PER_SECOND',
        setting('VIDEO_TOTAL_BYTES_PER_SECOND', 5 * 1048576)
    ),
    downloadUserBytesPerSecond: setting(
        'FILE_DOWNLOAD_USER_BYTES_PER_SECOND',
        2 * 1048576
    ),
    downloadTotalBytesPerSecond: setting(
        'FILE_DOWNLOAD_TOTAL_BYTES_PER_SECOND',
        5 * 1048576
    ),
    maxConcurrent: setting('FILE_MAX_CONCURRENT', 3),
    storageBytes: setting('FILE_STORAGE_BYTES', 2 * 1024 * 1048576),
    retentionSeconds: setting('FILE_RETENTION_SECONDS', 3600),
});
export class FileRouter extends BaseRouter {
    private readonly policy = filePolicy();
    private readonly root = path.resolve(
        process.env.FILE_DIR || './data/files'
    );
    private readonly users = new UserDbManager();
    private readonly tickets = new Map<string, Ticket>();
    private readonly busy = new Set<number>();
    private downloads = activeDownloads;
    private reserved = 0;
    private used = 0;
    private queue = Promise.resolve();
    private readonly initialize: Promise<void>;
    private readonly cleanup: ReturnType<typeof setInterval>;
    private exclusive<T>(action: () => Promise<T>): Promise<T> {
        const result = this.queue.then(action);
        this.queue = result.then(
            () => {},
            () => {}
        );
        return result;
    }
    dispose() {
        clearInterval(this.cleanup);
    }
    constructor() {
        super();
        this.initialize = this.initializeStorage();
        this.initialize.catch(() => {});
        this.cleanup = setInterval(() => {
            void this.initialize
                .then(() => this.exclusive(() => this.sweep()))
                .catch(() => {});
        }, 60000);
        this.cleanup.unref();
        const r = this.getRouter();
        traffic();
        r.get('/policy', (_, res) =>
            res.json({ ...this.policy, traffic: traffic().status() })
        );
        r.post('/uploads', (req, res) =>
            this.guard(res, () => this.reserve(req, res))
        );
        r.put('/uploads/:token', (req, res) =>
            this.guard(res, () => this.upload(req, res))
        );
        r.delete('/uploads/:token', (req, res) => {
            const t = this.tickets.get(req.params.token);
            if (t && !t.receiving) this.release(req.params.token, t);
            res.sendStatus(204);
        });
        r.delete('/:id', (req, res) =>
            this.guard(res, async () => {
                const owner = await this.authenticate(req);
                await this.exclusive(async () => {
                    const info = await this.info(req.params.id);
                    if (info.owner !== owner)
                        this.fail(
                            403,
                            '본인이 올린 파일만 취소할 수 있습니다.'
                        );
                    await this.remove(this.directory(info.id));
                    await this.sweep();
                });
                res.sendStatus(204);
            })
        );
        r.get('/:id/info', (req, res) =>
            this.guard(res, async () => {
                res.set('Cache-Control', 'no-store').json(
                    this.publicInfo(await this.info(req.params.id))
                );
            })
        );
        r.get('/:id/download', (req, res) =>
            this.guard(res, async () => {
                const info = await this.info(req.params.id);
                const encoded = encodeURIComponent(info.name).replace(
                    /['()*]/g,
                    (c) => '%' + c.charCodeAt(0).toString(16)
                );
                res.set({
                    'Content-Type': 'application/octet-stream',
                    'Content-Disposition': `attachment; filename="attachment"; filename*=UTF-8''${encoded}`,
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Security-Policy': "sandbox; default-src 'none'",
                    'Cache-Control': 'private, no-store',
                });
                res.set('Accept-Ranges', 'bytes');
                let start = 0,
                    end = info.bytes - 1;
                const ranges = req.range(info.bytes, { combine: true });
                if (ranges === -1) {
                    res.set(
                        'Content-Range',
                        'bytes */' + info.bytes
                    ).sendStatus(416);
                    return;
                }
                // Without validators, If-Range requests safely receive the full representation.
                if (
                    !req.headers['if-range'] &&
                    ranges &&
                    ranges !== -2 &&
                    ranges.type === 'bytes' &&
                    ranges.length === 1
                ) {
                    start = ranges[0].start;
                    end = ranges[0].end;
                    res.status(206).set(
                        'Content-Range',
                        'bytes ' + start + '-' + end + '/' + info.bytes
                    );
                }
                res.set('Content-Length', String(end - start + 1));
                if (req.method === 'HEAD') {
                    res.end();
                    return;
                }
                // Public share links have no Bearer header. Use the actual peer, never an untrusted forwarding header.
                const peer = req.socket.remoteAddress || 'unknown';
                const active = this.downloads.get(peer) || 0;
                if (
                    active >= 2 ||
                    [...this.downloads.values()].reduce((a, b) => a + b, 0) >= 8
                ) {
                    res.removeHeader('Content-Length');
                    res.status(429).end();
                    return;
                }
                this.downloads.set(peer, active + 1);
                const controller = new AbortController();
                const abort = () => controller.abort();
                res.once('close', abort);
                const timer = setTimeout(abort, 3600000);
                const global = sharedDownloadBucket(
                    this.policy.downloadTotalBytesPerSecond
                );
                const user = sharedUserBucket(
                    peer,
                    this.policy.downloadUserBytesPerSecond,
                    'download',
                    this.policy.downloadTotalBytesPerSecond
                );
                const limiter = new Transform({
                    transform(chunk, _, done) {
                        void (async () => {
                            await user.take(chunk.length, controller.signal);
                            await global.take(chunk.length, controller.signal);
                        })().then(
                            () => done(null, chunk),
                            (error) => done(error)
                        );
                    },
                });
                try {
                    await pipeline(
                        createReadStream(
                            path.join(this.directory(info.id), 'blob'),
                            { start, end, highWaterMark: 16384 }
                        ),
                        limiter,
                        res,
                        { signal: controller.signal }
                    );
                } finally {
                    clearTimeout(timer);
                    res.off('close', abort);
                    const remaining = (this.downloads.get(peer) || 1) - 1;
                    if (remaining) this.downloads.set(peer, remaining);
                    else this.downloads.delete(peer);
                }
            })
        );
        r.get('/:id/view', (req, res) =>
            this.guard(res, async () => {
                const info = await this.info(req.params.id),
                    name = this.escape(info.name);
                res.set({
                    'Content-Security-Policy':
                        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
                    'X-Content-Type-Options': 'nosniff',
                    'Cache-Control': 'no-store',
                });
                res.type('html').send(
                    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${name}</title><meta property="og:title" content="파일: ${name}"><style>body{background:#282c34;color:white;font:16px sans-serif;padding:24px;overflow-wrap:anywhere}a{color:#ff4081}</style><h1>${name}</h1><p>${(
                        info.bytes / 1048576
                    ).toFixed(1)} MB · ${Math.ceil(
                        this.policy.retentionSeconds / 60
                    )}분 보관</p><a href="download" download>다운로드</a>`
                );
            })
        );
    }
    private directory(id: string, pending = false) {
        if (!uuid.test(id)) this.fail(404, '파일을 찾을 수 없습니다.');
        return path.join(this.root, ...(pending ? ['pending', id] : [id]));
    }
    private async remove(target: string) {
        const resolved = path.resolve(target);
        if (!resolved.startsWith(this.root + path.sep))
            throw Error('Invalid storage target');
        await fs.rm(resolved, { recursive: true, force: true });
    }
    private async initializeStorage() {
        await fs.mkdir(path.join(this.root, 'pending'), { recursive: true });
        for (const id of await fs.readdir(path.join(this.root, 'pending')))
            if (uuid.test(id)) await this.remove(this.directory(id, true));
        await this.sweep();
    }
    private async sweep() {
        let used = 0;
        for (const id of await fs.readdir(this.root)) {
            if (!uuid.test(id)) continue;
            const dir = this.directory(id);
            try {
                const info = JSON.parse(
                    await fs.readFile(path.join(dir, 'info.json'), 'utf8')
                );
                if (info.expires <= Date.now()) {
                    await this.remove(dir);
                    continue;
                }
            } catch {}
            for (const item of await fs.readdir(dir)) {
                try {
                    used += (await fs.stat(path.join(dir, item))).size;
                } catch {}
            }
        }
        this.used = used;
    }
    private fail(status: number, message: string): never {
        throw Object.assign(Error(message), { status });
    }
    private async guard(res: Response, action: () => Promise<unknown>) {
        try {
            await this.initialize;
            await action();
        } catch (e) {
            if (!res.headersSent && !res.destroyed)
                res.status((e as any).status || 503).json({
                    error: (e as any).status
                        ? (e as Error).message
                        : '파일 저장소를 사용할 수 없습니다.',
                });
        }
    }
    private async authenticate(req: Request) {
        const key = /^Bearer ([^\s]{1,256})$/.exec(
            req.get('Authorization') || ''
        )?.[1];
        if (!key) this.fail(401, '로그인이 필요합니다.');
        const owner = await this.users.getIdx(key!);
        if (!Number.isSafeInteger(owner) || owner < 1)
            this.fail(401, '로그인이 필요합니다.');
        return owner;
    }
    private publicInfo({ owner, ...info }: StoredFile) {
        return info;
    }
    private async info(id: string): Promise<StoredFile> {
        const dir = this.directory(id);
        let info: StoredFile;
        try {
            info = JSON.parse(
                await fs.readFile(path.join(dir, 'info.json'), 'utf8')
            );
        } catch {
            return this.fail(404, '파일을 찾을 수 없습니다.');
        }
        if (info.id !== id) this.fail(404, '파일을 찾을 수 없습니다.');
        if (info.expires <= Date.now())
            this.fail(410, '보관 기간이 만료된 파일입니다.');
        return info;
    }
    private escape(s: string) {
        return s.replace(
            /[&<>"']/g,
            (c) =>
                ({
                    '&': '&amp;',
                    '<': '&lt;',
                    '>': '&gt;',
                    '"': '&quot;',
                    "'": '&#39;',
                }[c]!)
        );
    }
    private release(token: string, t: Ticket) {
        if (!this.tickets.delete(token)) return;
        this.busy.delete(t.owner);
        this.reserved -= t.bytes + 8192;
    }
    private async reserve(req: Request, res: Response) {
        const owner = await this.authenticate(req),
            { bytes, name } = req.body || {};
        if (
            !Number.isSafeInteger(bytes) ||
            bytes < 1 ||
            bytes > this.policy.maxBytes
        )
            this.fail(413, '파일 크기 제한을 초과했습니다.');
        if (
            typeof name !== 'string' ||
            !name.trim() ||
            name.length > 200 ||
            /[\\/\x00-\x1f\x7f]/.test(name)
        )
            this.fail(400, '올바른 파일 이름을 입력해 주세요.');
        const normalized = name.replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
        if (!normalized.trim())
            this.fail(400, '올바른 파일 이름을 입력해 주세요.');
        try {
            encodeURIComponent(normalized);
        } catch {
            this.fail(400, '올바른 파일 이름을 입력해 주세요.');
        }
        await this.exclusive(async () => {
            for (const [token, t] of this.tickets)
                if (!t.receiving && t.expires < Date.now())
                    this.release(token, t);
            if (
                this.busy.has(owner) ||
                this.tickets.size >= this.policy.maxConcurrent
            )
                this.fail(
                    429,
                    '업로드가 진행 중입니다. 잠시 후 다시 시도해 주세요.'
                );
            await this.sweep();
            const allocation = bytes + 8192;
            if (
                this.used + this.reserved + allocation >
                this.policy.storageBytes
            )
                this.fail(507, '파일 저장 용량이 부족합니다.');
            const disk = await fs.statfs(this.root);
            if (disk.bavail * disk.bsize < allocation + 128 * 1048576)
                this.fail(507, '디스크 공간이 부족합니다.');
            const token = randomBytes(32).toString('hex');
            this.tickets.set(token, {
                owner,
                name: normalized,
                bytes,
                receiving: false,
                expires: Date.now() + 60000,
            });
            this.busy.add(owner);
            this.reserved += allocation;
            res.set('Cache-Control', 'no-store').status(201).json({ token });
        });
    }
    private async upload(req: Request, res: Response) {
        const token = req.params.token,
            t = this.tickets.get(token);
        if (!t || t.receiving || t.expires < Date.now())
            this.fail(410, '업로드 요청이 만료되었습니다.');
        t.receiving = true;
        const id = randomUUID(),
            pending = this.directory(id, true),
            abort = new AbortController();
        let committed = false;
        const timer = setTimeout(() => {
            abort.abort();
            req.destroy();
        }, 60 * 60000);
        const closed = () => {
            if (!res.writableFinished) abort.abort();
        };
        res.once('close', closed);
        try {
            if (
                req.get('Content-Type')?.split(';')[0] !==
                    'application/octet-stream' ||
                req.get('Content-Encoding')
            )
                this.fail(415, '잘못된 전송 형식입니다.');
            if (
                req.get('Content-Length') &&
                Number(req.get('Content-Length')) !== t.bytes
            )
                this.fail(413, '파일 크기가 일치하지 않습니다.');
            await fs.mkdir(pending);
            const output = await fs.open(path.join(pending, 'blob'), 'wx');
            let written = 0;
            const userBucket = sharedUserBucket(
                    t.owner,
                    this.policy.userBytesPerSecond
                ),
                bucket = sharedUploadBucket(this.policy.totalBytesPerSecond);
            try {
                for await (const chunk of req) {
                    if (written + chunk.length > t.bytes)
                        this.fail(413, '파일 크기 제한을 초과했습니다.');
                    for (
                        let offset = 0;
                        offset < chunk.length;
                        offset += 16384
                    ) {
                        const piece = chunk.subarray(offset, offset + 16384);
                        await userBucket.take(piece.length, abort.signal);
                        await bucket.take(piece.length, abort.signal);
                        let position = 0;
                        while (position < piece.length) {
                            const result = await output.write(
                                piece,
                                position,
                                piece.length - position
                            );
                            if (!result.bytesWritten)
                                throw Error('Write failed');
                            position += result.bytesWritten;
                        }
                    }
                    written += chunk.length;
                }
            } finally {
                await output.close();
            }
            if (written !== t.bytes)
                this.fail(400, '전송이 완료되지 않았습니다.');
            abort.signal.throwIfAborted();
            const created = Date.now();
            const info: StoredFile = {
                id,
                owner: t.owner,
                name: t.name,
                bytes: written,
                created,
                expires: created + this.policy.retentionSeconds * 1000,
            };
            await fs.writeFile(
                path.join(pending, 'info.json'),
                JSON.stringify(info),
                { flag: 'wx' }
            );
            await this.exclusive(async () => {
                abort.signal.throwIfAborted();
                await fs.rename(pending, this.directory(id));
                committed = true;
                this.used +=
                    written +
                    (await fs.stat(path.join(this.directory(id), 'info.json')))
                        .size;
            });
            if (abort.signal.aborted) {
                await this.exclusive(async () => {
                    await this.remove(this.directory(id));
                    await this.sweep();
                });
                abort.signal.throwIfAborted();
            }
            this.release(token, t);
            res.set('Cache-Control', 'no-store')
                .status(201)
                .json(this.publicInfo(info));
        } finally {
            clearTimeout(timer);
            res.removeListener('close', closed);
            await this.remove(pending).catch(() => {});
            if (committed && abort.signal.aborted)
                await this.exclusive(async () => {
                    await this.remove(this.directory(id));
                    await this.sweep();
                }).catch(() => {});
            this.release(token, t);
        }
    }
}
