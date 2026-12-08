import { readFile } from 'fs/promises';
import { performance } from 'perf_hooks';
import { setTimeout as sleep } from 'timers/promises';

type Direction = 'upload' | 'download';
export type Counters = { interface: string; upload: number; download: number };

// Select the lowest-metric default-route interface, excluding loopback/bridge totals.
export function parseCounters(
    routes: string,
    devices: string,
    selected?: string
): Counters {
    const candidates = routes
        .trim()
        .split('\n')
        .slice(1)
        .map((line) => line.trim().split(/\s+/))
        .filter((p) => p[1] === '00000000' && (parseInt(p[3], 16) & 1) !== 0)
        .sort((a, b) => Number(a[6]) - Number(b[6]));
    const name = selected || candidates[0]?.[0];
    if (!name || name === 'lo') throw Error('No external interface');
    const line = devices
        .split('\n')
        .find((line) => line.trim().startsWith(name + ':'));
    if (!line) throw Error('Interface missing');
    const fields = line
        .slice(line.indexOf(':') + 1)
        .trim()
        .split(/\s+/);
    const upload = Number(fields[0]),
        download = Number(fields[8]);
    if (![upload, download].every((n) => Number.isSafeInteger(n) && n >= 0))
        throw Error('Invalid counters');
    return { interface: name, upload, download };
}

export class TrafficController {
    private previous?: Counters & { time: number };
    private measuredAt = -Infinity;
    private own = { upload: 0, download: 0 };
    private background = { upload: 0, download: 0 };
    private smooth = { upload: 0, download: 0 };
    private boost = { upload: 1, download: 1 };
    private quiet = { upload: 0, download: 0 };
    constructor(
        readonly capacity = 90_000_000 / 8,
        private clock = () => performance.now()
    ) {
        if (!Number.isFinite(capacity) || capacity <= 0)
            throw Error('Invalid link capacity');
    }
    record(direction: Direction, bytes: number) {
        this.own[direction] += bytes;
    }
    fail() {
        this.previous = undefined;
        this.measuredAt = -Infinity;
        this.own = { upload: 0, download: 0 };
        this.boost = { upload: 1, download: 1 };
        this.quiet = { upload: 0, download: 0 };
    }
    sample(counters: Counters) {
        const now = this.clock(),
            previous = this.previous;
        this.previous = { ...counters, time: now };
        const own = this.own;
        this.own = { upload: 0, download: 0 };
        if (!previous || previous.interface !== counters.interface) {
            this.measuredAt = -Infinity;
            this.boost = { upload: 1, download: 1 };
            this.quiet = { upload: 0, download: 0 };
            return;
        }
        const seconds = (now - previous.time) / 1000;
        if (
            seconds <= 0 ||
            seconds > 15 ||
            counters.upload < previous.upload ||
            counters.download < previous.download
        ) {
            this.fail();
            return;
        }
        const fresh = !Number.isFinite(this.measuredAt);
        for (const direction of ['upload', 'download'] as const) {
            const rate = (counters[direction] - previous[direction]) / seconds;
            const background = Math.max(0, rate - own[direction] / seconds);
            this.smooth[direction] = fresh
                ? rate
                : this.smooth[direction] * 0.7 + rate * 0.3;
            // React to sudden congestion immediately; smooth only the recovery.
            this.background[direction] = fresh
                ? background
                : Math.max(
                      background,
                      this.background[direction] * 0.7 + background * 0.3
                  );
            if (
                rate >= this.capacity * 0.8 ||
                this.smooth[direction] >= this.capacity * 0.8
            ) {
                this.boost[direction] = 1;
                this.quiet[direction] = 0;
            } else if (
                rate < this.capacity * 0.65 &&
                this.smooth[direction] < this.capacity * 0.65
            ) {
                this.quiet[direction] += seconds;
                if (this.quiet[direction] >= 30)
                    this.boost[direction] = Math.max(
                        this.boost[direction],
                        Math.min(
                            1.5,
                            1 +
                                0.1 *
                                    (1 +
                                        Math.floor(
                                            (this.quiet[direction] - 30) / 10
                                        ))
                        )
                    );
            } else {
                this.quiet[direction] = 0;
                // Hold the current boost in the middle band to avoid oscillating
                // when our own increased throughput crosses the quiet threshold.
            }
        }
        this.measuredAt = now;
    }
    factor(direction: Direction, base: number) {
        if (this.clock() - this.measuredAt > 15000) return 1;
        return Math.max(
            Math.min(1, 32768 / base),
            Math.min(
                this.boost[direction],
                (this.capacity * 0.8 - this.background[direction]) / base
            )
        );
    }
    status() {
        return {
            linkMbps: (this.capacity * 8) / 1e6,
            reservePercent: 20,
            measurementAvailable: this.clock() - this.measuredAt <= 15000,
            uploadBoost: this.boost.upload,
            downloadBoost: this.boost.download,
        };
    }
}

let controller: TrafficController | undefined;
export function traffic() {
    if (controller) return controller;
    controller = new TrafficController(
        (Number(process.env.TRANSFER_LINK_MBPS || 90) * 1e6) / 8
    );
    if (
        process.platform === 'linux' &&
        process.env.TRANSFER_ADAPTIVE_ENABLED !== 'false'
    ) {
        const current = controller;
        let polling = false;
        const poll = async () => {
            if (polling) return;
            polling = true;
            try {
                const [routes, devices] = await Promise.all([
                    readFile('/proc/net/route', 'utf8'),
                    readFile('/proc/net/dev', 'utf8'),
                ]);
                current.sample(
                    parseCounters(
                        routes,
                        devices,
                        process.env.TRANSFER_INTERFACE
                    )
                );
            } catch {
                current.fail();
            } finally {
                polling = false;
            }
        };
        void poll();
        setInterval(() => {
            void poll();
        }, 5000).unref();
    }
    return controller;
}

export class UploadBucket {
    private tokens: number;
    private updated = performance.now();
    constructor(
        private readonly base: number,
        private readonly rate = () => base,
        private readonly consumed?: (bytes: number) => void
    ) {
        this.tokens = base;
    }
    async take(bytes: number, signal: AbortSignal): Promise<void> {
        while (bytes > 0) {
            signal.throwIfAborted();
            const now = performance.now(),
                rate = Math.max(1, this.rate());
            this.tokens = Math.min(
                rate,
                this.tokens + ((now - this.updated) * rate) / 1000
            );
            this.updated = now;
            const available = Math.min(bytes, Math.floor(this.tokens));
            this.tokens -= available;
            bytes -= available;
            this.consumed?.(available);
            if (bytes > 0)
                await sleep(
                    Math.max(2, Math.min(50, (bytes * 1000) / rate)),
                    undefined,
                    { signal }
                );
        }
    }
}

const aggregate = new Map<Direction, { base: number; bucket: UploadBucket }>();
const users = new Map<string, { bucket: UploadBucket; used: number }>();
function globalBucket(direction: Direction, rate: number): UploadBucket {
    const old = aggregate.get(direction);
    if (old) {
        old.base = Math.min(old.base, rate);
        return old.bucket;
    }
    const entry = { base: rate, bucket: undefined as unknown as UploadBucket };
    entry.bucket = new UploadBucket(
        rate,
        () => entry.base * traffic().factor(direction, entry.base),
        (bytes) => traffic().record(direction, bytes)
    );
    aggregate.set(direction, entry);
    return entry.bucket;
}
export const sharedUploadBucket = (rate: number) =>
    globalBucket('upload', rate);
export const sharedDownloadBucket = (rate: number) =>
    globalBucket('download', rate);
export function sharedUserBucket(
    user: number | string,
    rate: number,
    direction: Direction = 'upload',
    total = 5 * 1048576
): UploadBucket {
    const now = Date.now();
    for (const [key, entry] of users)
        if (now - entry.used > 3600000) users.delete(key);
    const key = `${direction}:${user}:${rate}`;
    let entry = users.get(key);
    if (!entry) {
        entry = {
            bucket: new UploadBucket(
                rate,
                () =>
                    rate *
                    traffic().factor(
                        direction,
                        aggregate.get(direction)?.base || total
                    )
            ),
            used: now,
        };
        users.set(key, entry);
    }
    entry.used = now;
    return entry.bucket;
}
