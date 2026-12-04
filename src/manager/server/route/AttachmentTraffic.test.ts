import { describe, it, expect } from 'vitest';
import {
    TrafficController,
    parseCounters,
    UploadBucket,
} from './AttachmentTraffic';

describe('90 Mbps adaptive attachment bandwidth', () => {
    function fixture() {
        let now = 0,
            upload = 0,
            download = 0;
        const traffic = new TrafficController(11_250_000, () => now);
        traffic.sample({ interface: 'eth0', upload, download });
        return {
            traffic,
            tick(rx: number, tx: number, ownedRx = 0, ownedTx = 0) {
                now += 5000;
                upload += rx * 5;
                download += tx * 5;
                traffic.record('upload', ownedRx * 5);
                traffic.record('download', ownedTx * 5);
                traffic.sample({ interface: 'eth0', upload, download });
            },
            advance(ms: number) {
                now += ms;
            },
        };
    }
    it('boosts only after 30 quiet seconds, gradually to 1.5 times', () => {
        const f = fixture();
        for (let i = 0; i < 5; i++) f.tick(1e6, 1e6);
        expect(f.traffic.factor('upload', 5 * 1048576)).toBe(1);
        f.tick(1e6, 1e6);
        expect(f.traffic.factor('upload', 5 * 1048576)).toBeCloseTo(1.1);
        for (let i = 0; i < 8; i++) f.tick(1e6, 1e6);
        expect(f.traffic.factor('upload', 5 * 1048576)).toBe(1.5);
        f.tick(7_600_000, 7_600_000, 7_600_000, 7_600_000);
        expect(f.traffic.factor('upload', 5 * 1048576)).toBe(1.5);
    });
    it('reduces immediately for broadcast traffic and treats RX/TX separately', () => {
        const f = fixture();
        for (let i = 0; i < 14; i++) f.tick(0, 0);
        f.tick(1e6, 8e6);
        expect(f.traffic.factor('upload', 5e6)).toBe(1.5);
        expect(f.traffic.factor('download', 5e6)).toBeCloseTo(0.2);
        f.tick(11e6, 11e6);
        expect(f.traffic.factor('upload', 5e6)).toBeLessThan(0.01);
    });
    it('subtracts controlled traffic when estimating spare background capacity', () => {
        const f = fixture();
        f.tick(7e6, 7e6, 5e6, 5e6);
        expect(f.traffic.factor('download', 5e6)).toBe(1);
        expect(f.traffic.status().linkMbps).toBe(90);
    });
    it('returns to baseline for stale samples, failure, resets and interface changes', () => {
        const f = fixture();
        for (let i = 0; i < 14; i++) f.tick(1e6, 1e6);
        f.advance(16000);
        expect(f.traffic.factor('upload', 5e6)).toBe(1);
        f.traffic.fail();
        expect(f.traffic.status().measurementAvailable).toBe(false);
        f.traffic.sample({ interface: 'eth1', upload: 0, download: 0 });
        expect(f.traffic.factor('download', 5e6)).toBe(1);
        f.tick(0, 0);
        f.traffic.sample({ interface: 'eth0', upload: 0, download: 0 });
        expect(f.traffic.status().measurementAvailable).toBe(false);
    });
    it('reads the routed interface without double-counting docker/loopback', () => {
        const routes =
            'Iface Destination Gateway Flags RefCnt Use Metric Mask\neth1 00000000 0 0003 0 0 200 0\neth0 00000000 0 0003 0 0 100 0';
        const devices =
            'eth0: 100 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0\neth1: 300 0 0 0 0 0 0 0 400 0 0 0 0 0 0 0\nlo: 99999 0 0 0 0 0 0 0 99999';
        expect(parseCounters(routes, devices)).toEqual({
            interface: 'eth0',
            upload: 100,
            download: 200,
        });
        expect(parseCounters(routes, devices, 'eth1').download).toBe(400);
        expect(() => parseCounters('', devices)).toThrow();
    });
    it('applies a changed limit to an active stream and aborts promptly', async () => {
        let rate = 100000;
        const bucket = new UploadBucket(100000, () => rate);
        const signal = new AbortController();
        await bucket.take(100000, signal.signal);
        rate = 1000;
        const started = performance.now();
        await bucket.take(1500, signal.signal);
        expect(performance.now() - started).toBeGreaterThan(1200);
        const pending = bucket.take(100000, signal.signal);
        signal.abort();
        await expect(pending).rejects.toThrow();
    });
});
