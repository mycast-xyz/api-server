import { botStream } from '../../../../models/userbot/UserBotStream';
import { Request, Response } from 'express';
import { BaseRouter } from '../BaseRouter';
import { UserBotRepository } from '../../../../models/userbot/UserBotRepository';
import { PhotoHandler } from '../../../../models/photo/PhotoHandler';
import { sharedUploadBucket, sharedUserBucket } from '../AttachmentTraffic';

export const botImagePolicy = { maxBytes: 8 * 1048576, ownerRequestsPerMinute: 6, maxConcurrent: 2,
    mimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] };

export function imageMime(data: Buffer): string | null {
    if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
    if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
    if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
    if (data.length >= 12 && data.subarray(0,4).toString('ascii') === 'RIFF' && data.subarray(8,12).toString('ascii') === 'WEBP') return 'image/webp';
    return null;
}

export const botCapabilities = {
    schemaVersion: 1,
    authentication: { scheme: 'Bearer', tokenPrefix: 'mub_', header: 'Authorization', neverUseOwnerSession: true },
    apiBase: 'https://mycast.xyz:9011',
    endpoints: [
        { method: 'GET', path: '/user-bots/capabilities', description: 'Discover supported bot APIs, limits and chat commands.', response: 'This JSON object. Discover again after reconnecting or upgrading.' },
        { method: 'POST', path: '/user-bots/images', description: 'Upload image bytes. Does not post a chat message.',
            request: { body: 'raw binary image file (not multipart, JSON or base64)', contentTypes: botImagePolicy.mimeTypes, maxBytes: botImagePolicy.maxBytes },
            response: { status: 201, fields: ['url', 'hash', 'mimeType', 'width', 'height'], next: 'Send url as resource.msg with resource.type=image over the authenticated WebSocket.' },
            storage: 'Same Imgur upload and owner photo gallery as human images. Third-party hosting; no fixed retention guaranteed.' },
        { method: 'GET', path: '/user-bots/stream', description: 'RTMP server and public stream key for this bot. Use in OBS without the chat token. No chat connection required.',
            response: { status: 200, fields: ['server', 'streamKey'] } },
    ],
    imageUploadLimits: { ...botImagePolicy, maxConcurrentPerOwner: 1, receiveTimeoutSeconds: 60, providerTimeoutSeconds: 60, userBytesPerSecond: 1048576,
        totalBytesPerSecond: 5 * 1048576, adaptiveTraffic: true },
    websocket: { url: 'wss://mycast.xyz:8002',
        commands: [
            { commandType: 'user-bot-login', resource: { token: '<bot token>' }, success: 'user-bot-authenticated' },
            { commandType: 'user-bot-chat', resource: { msg: '<text or URL>', type: 'chat' }, description: 'Same text, emoji, link, image URL and video card processing as human chat.' },
            { commandType: 'user-bot-chat', resource: { msg: '<HTTP(S) image URL>', type: 'image' }, description: 'Explicit image display; also accepts photo as an alias. No inline base64.' },
        ], maxMessageCharacters: 2000, perBotMessagesPer10Seconds: 10, perOwnerMessagesPer10Seconds: 20,
        linkPreviewUpdate: { commandType: 'link-update', response: { chatHash: '<original chat hash>', title: '<title>', thumbnail: '<thumbnail URL>' } },
        duplicateConnectionsAllowed: false, reconnect: 'Reconnect with backoff after server restart, then send user-bot-login again.',
        errors: ['AUTHENTICATION_FAILED','LOGIN_REQUIRED','SCOPE_DENIED','INVALID_MESSAGE','RATE_LIMITED','LIMIT_EXCEEDED','TOKEN_REVOKED','UNAVAILABLE','STOPPED'] },
    httpErrors: { '400': 'Empty body or malformed request', '401': 'Invalid, revoked, expired token or disabled owner', '413': 'Image exceeds maxBytes',
        '415': 'Unsupported or mismatched image format / content encoding', '429': 'Owner quota or concurrent upload limit; honor Retry-After', '503': 'Authentication storage or image provider unavailable' },
};

type Bot = { id: string; owner: number };
type Dependencies = { authenticateBot(token: string): Promise<Bot> };
type Uploader = Pick<PhotoHandler, 'uploadPhotoForUser'>;
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });

export class UserBotMediaRouter extends BaseRouter {
    private busy = new Set<number>();
    private quota = new Map<number, { start: number; count: number }>();
    constructor(private readonly repository: Dependencies = new UserBotRepository(), private readonly photos: Uploader = new PhotoHandler()) {
        super();
        const r = this.getRouter();
        r.use((_, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); next(); });
        r.get('/capabilities', (req, res) => this.guard(res, async () => { await this.authenticate(req); res.json(botCapabilities); }));
        r.get('/stream', (req, res) => this.guard(res, async () => {
            const bot = await this.authenticate(req);
            res.json(botStream(bot.id));
        }));
        r.post('/images', (req, res) => this.guard(res, () => this.upload(req, res)));
    }
    private authenticate(req: Request): Promise<Bot> {
        const token = /^Bearer (mub_[A-Za-z0-9_-]{43})$/.exec(req.get('Authorization') || '')?.[1];
        if (!token) throw failure(401, '유효한 봇 토큰이 필요합니다.');
        return this.repository.authenticateBot(token);
    }
    private async guard(res: Response, action: () => Promise<void>) {
        try { await action(); }
        catch (error) {
            const status = [400,401,413,415,429].includes((error as any).status) ? (error as any).status : 503;
            if (!res.headersSent && !res.destroyed) res.status(status).json({ error: status === 503 ? '이미지 업로드 또는 인증 서비스를 사용할 수 없습니다.' : (error as Error).message });
        }
    }
    private async upload(req: Request, res: Response): Promise<void> {
        const bot = await this.authenticate(req);
        const mime = (req.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
        if (!botImagePolicy.mimeTypes.includes(mime) || (req.get('Content-Encoding') || 'identity') !== 'identity') throw failure(415, 'PNG/JPEG/GIF/WebP 원본 파일을 보내 주세요.');
        const expected = req.get('Content-Length');
        if (expected && (!/^\d+$/.test(expected) || Number(expected) < 1)) throw failure(400, '빈 파일은 보낼 수 없습니다.');
        if (expected && Number(expected) > botImagePolicy.maxBytes) throw failure(413, '이미지는 최대 8MiB입니다.');
        const now = Date.now();
        for (const [owner, q] of this.quota) if (now - q.start >= 60000) this.quota.delete(owner);
        let q = this.quota.get(bot.owner);
        if (this.busy.has(bot.owner) || this.busy.size >= botImagePolicy.maxConcurrent || (q && q.count >= botImagePolicy.ownerRequestsPerMinute)) {
            res.set('Retry-After', '60'); throw failure(429, '잠시 후 다시 업로드해 주세요.');
        }
        if (!q) { q = { start: now, count: 0 }; this.quota.set(bot.owner, q); }
        q.count++; this.busy.add(bot.owner);
        const controller = new AbortController();
        const timer = setTimeout(() => { controller.abort(); req.destroy(); }, 60000); timer.unref();
        const aborted = () => controller.abort(); req.once('aborted', aborted);
        try {
            const buffers: Buffer[] = []; let bytes = 0;
            const user = sharedUserBucket(bot.owner, 1048576);
            const total = sharedUploadBucket(5 * 1048576);
            for await (const raw of req) {
                const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                bytes += chunk.length;
                if (bytes > botImagePolicy.maxBytes) throw failure(413, '이미지는 최대 8MiB입니다.');
                await user.take(chunk.length, controller.signal); await total.take(chunk.length, controller.signal);
                buffers.push(chunk);
            }
            if (!bytes) throw failure(400, '빈 파일은 보낼 수 없습니다.');
            clearTimeout(timer);
            const data = Buffer.concat(buffers);
            if (imageMime(data) !== mime) throw failure(415, '이미지 내용과 Content-Type이 일치하지 않습니다.');
            // Check revocation/ownership again after receiving the body, before uploading externally.
            const current = await this.authenticate(req);
            if (current.id !== bot.id || current.owner !== bot.owner) throw failure(401, '봇 인증이 변경되었습니다.');
            const photo = await this.photos.uploadPhotoForUser(bot.owner, `data:${mime};base64,${data.toString('base64')}`);
            if (!photo) throw Error('Image provider rejected the upload');
            res.status(201).json({ url: photo.url, hash: photo.imgurHash, mimeType: photo.type, width: photo.width, height: photo.height });
        } finally { clearTimeout(timer); req.removeListener('aborted', aborted); this.busy.delete(bot.owner); }
    }
}
