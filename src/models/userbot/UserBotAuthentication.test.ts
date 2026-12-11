import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { UserBotRepository } from './UserBotRepository';

describe('bot-only API token verification', () => {
    it('uses a fingerprint and requires active bot/token and confirmed owner', async () => {
        const execute = vi.fn(async () => [[{ id: 'bot', owner_idx: 12 }], []]);
        const repository = new UserBotRepository({ execute } as any);
        const token = 'mub_' + 'A'.repeat(43);
        expect(await repository.authenticateBot(token)).toEqual({ id: 'bot', owner: 12 });
        const [sql, args] = execute.mock.calls[0] as unknown as [string, string[]];
        expect(args).toEqual([createHash('sha256').update(token).digest('hex')]);
        for (const condition of ['t.revoked_at IS NULL', 't.expires_at>UTC_TIMESTAMP()', 'b.deleted_at IS NULL', 'u.confirm=1']) expect(sql).toContain(condition);
    });
    it('rejects owner session keys before querying and rejects revoked/missing bot', async () => {
        const execute = vi.fn(async () => [[], []]);
        const repository = new UserBotRepository({ execute } as any);
        await expect(repository.authenticateBot('owner-session-key')).rejects.toMatchObject({ status: 401 });
        expect(execute).not.toHaveBeenCalled();
        await expect(repository.authenticateBot('mub_' + 'A'.repeat(43))).rejects.toMatchObject({ status: 401 });
    });
});
