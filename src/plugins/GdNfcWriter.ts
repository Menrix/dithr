/**
 * Good Display / Picksmart NFC Tag Writer "DMPENRAB1" (D series badges).
 *
 * Unlike a plain NFC reader, this writer does the whole NFC work itself
 * (talking to the badge, compression, refresh). The computer only sends:
 *   1. a short ASCII header that names the badge type, e.g.
 *      "picksmart&M=1&H=400&W=600&S=2&C=6"
 *   2. the raw pixel data (one colour code per pixel), in 250-byte pieces.
 *
 * The writer reports in text lines ending with "\r\n":
 *   "no card ..."          no badge on the writer
 *   "NfcNdefText:...&<id>" a badge was detected (ready to write)
 *   "done ..."             the badge finished
 *
 * Connection: USB serial (FTDI FT230X, 0403:6015), 115200 baud, 8N1.
 * Protocol taken from the official PC host software "NFC 1.0.10".
 */

export const GD_WRITER_USB = { usbVendorId: 0x0403, usbProductId: 0x6015 } as const;
export const GD_WRITER_BAUD = 115200;

/** Badges the writer supports, keyed by the DITHR device id */
export type GdWriterModel = {
    /** Header string understood by the writer firmware */
    header: string;
    /** Image size DITHR hands over (portrait, like the official software) */
    width: number;
    height: number;
    /** Hardware colour code for each entry of the device's hardwarePalette */
    colorCodes: number[];
    /** Bytes per piece and pause between pieces, as in the official software */
    chunkSize: number;
    chunkDelayMs: number;
};

export const GD_WRITER_MODELS: Record<string, GdWriterModel> = {
    // DMN036EW, 3.6" Spectra 6 (official software: id 3)
    'gooddisplay-360-sp6': {
        header: 'picksmart&M=1&H=400&W=600&S=2&C=6',
        width: 400,
        height: 600,
        // hardwarePalette order: black, white, red, yellow, green, blue
        colorCodes: [0, 1, 3, 2, 6, 5],
        chunkSize: 250,
        chunkDelayMs: 25,
    },
};

/**
 * Convert the (already dithered) image into the writer's pixel format:
 * 4 bits per pixel, two pixels per byte (first pixel in the high nibble),
 * rows from bottom to top, each row from right to left – exactly like the
 * official software (and like DITHR's own Spectra 6 NFC driver).
 */
export function encodeForGdWriter<P extends ArrayLike<unknown>>(
    image: { width: number; height: number; data: ArrayLike<number> },
    hardwarePalette: P,
    model: GdWriterModel,
    nearestIndex: (palette: P, r: number, g: number, b: number) => number,
): Uint8Array {
    const { width, height, data } = image;
    if (width !== model.width || height !== model.height) {
        throw new Error(`Image must be ${model.width}x${model.height}, got ${width}x${height}`);
    }
    if (hardwarePalette.length !== model.colorCodes.length) {
        throw new Error('Palette does not match the writer model');
    }

    const out = new Uint8Array(Math.ceil(width * height / 2));
    let offset = 0;
    let high = true;
    for (let row = height - 1; row >= 0; row--) {
        for (let col = width - 1; col >= 0; col--) {
            const i = (row * width + col) * 4;
            const code = model.colorCodes[nearestIndex(hardwarePalette, data[i], data[i + 1], data[i + 2])];
            if (high) {
                out[offset] = code << 4;
            } else {
                out[offset++] |= code;
            }
            high = !high;
        }
    }
    return out;
}

// ---------------------------------------------------------------- serial port

/** The small part of the Web Serial port this driver needs */
export interface GdSerialPort {
    readable: ReadableStream<Uint8Array> | null;
    writable: WritableStream<Uint8Array> | null;
    open(options: { baudRate: number }): Promise<void>;
    close(): Promise<void>;
    getInfo?(): { usbVendorId?: number; usbProductId?: number };
}

export function isGdWriterPort(port: { getInfo?(): { usbVendorId?: number; usbProductId?: number } }): boolean {
    const info = port.getInfo?.() ?? {};
    return info.usbVendorId === GD_WRITER_USB.usbVendorId && info.usbProductId === GD_WRITER_USB.usbProductId;
}

export type GdWriterLine =
    | { kind: 'no-card' }
    | { kind: 'card'; id: string }
    | { kind: 'done' }
    | { kind: 'other'; text: string };

/** Same parsing as the official software */
export function parseWriterLine(raw: string): GdWriterLine | null {
    const msg = raw.trim();
    if (!msg) return null;
    if (msg.startsWith('no card')) return { kind: 'no-card' };
    if (msg.startsWith('done')) return { kind: 'done' };
    if (msg.startsWith('NfcNdefText')) {
        const id = msg.substring(msg.indexOf(':') + 1).split('&').pop() ?? '';
        return { kind: 'card', id };
    }
    return { kind: 'other', text: msg };
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function abortError(): Error {
    const e = new Error('Cancelled');
    e.name = 'AbortError';
    return e;
}

/**
 * One open connection to the writer. Reads lines in the background so no
 * message is missed, and keeps track of whether a badge lies on the writer.
 */
export class GdNfcWriter {
    public debug = false;
    /** true after "NfcNdefText", false after "no card" */
    public cardPresent = false;
    public cardId = '';
    public readonly port: GdSerialPort;

    private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private readLoop: Promise<void> | null = null;
    private closed = false;
    /** Time of the last message from the writer */
    private lastLineAt = 0;
    private waiters = new Set<(line: GdWriterLine) => void>();

    private constructor(port: GdSerialPort) {
        this.port = port;
    }

    /** Open the port (if needed) and start listening */
    static async open(port: GdSerialPort): Promise<GdNfcWriter> {
        if (!port.readable || !port.writable) {
            try {
                await port.open({ baudRate: GD_WRITER_BAUD });
            } catch (e) {
                // Already open (e.g. from an earlier attempt on this page): close and retry once
                if ((e as Error)?.name !== 'InvalidStateError') throw e;
                await port.close().catch(() => {});
                await port.open({ baudRate: GD_WRITER_BAUD });
            }
        }
        const writer = new GdNfcWriter(port);
        writer.startReading();
        return writer;
    }

    get isOpen(): boolean {
        return !this.closed;
    }

    /**
     * Read lines in the background. Web Serial reports transmission errors
     * (framing, parity, overrun, break) as read errors; after such an error
     * the port offers a fresh stream, so reading simply continues.
     */
    private startReading() {
        if (!this.port.readable) throw new Error('The writer port is not readable');
        const decoder = new TextDecoder();
        let buffer = '';

        this.readLoop = (async () => {
            while (!this.closed && this.port.readable) {
                const reader = this.port.readable.getReader();
                this.reader = reader;
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        if (this.debug) {
                            console.log('[GD writer] raw', Array.from(value, b => b.toString(16).padStart(2, '0')).join(' '));
                        }
                        buffer += decoder.decode(value, { stream: true });
                        let nl: number;
                        while ((nl = buffer.indexOf('\n')) >= 0) {
                            const raw = buffer.slice(0, nl).replace(/\r$/, '');
                            buffer = buffer.slice(nl + 1);
                            this.handleLine(raw);
                        }
                        // Protect against a stream without line breaks
                        if (buffer.length > 4096) buffer = buffer.slice(-1024);
                    }
                    // done: the reader was cancelled (close) or the stream ended
                    break;
                } catch (e) {
                    if (this.closed) break;
                    console.warn('[GD writer] read error, continuing:', (e as Error)?.name, (e as Error)?.message);
                    buffer = '';
                    await sleep(50);
                } finally {
                    try { reader.releaseLock(); } catch { /* ignore */ }
                    if (this.reader === reader) this.reader = null;
                }
            }
            this.closed = true;
        })();
    }

    private handleLine(raw: string) {
        const line = parseWriterLine(raw);
        if (!line) return;
        this.lastLineAt = Date.now();
        if (this.debug) console.log('[GD writer] <', raw);
        if (line.kind === 'no-card') {
            this.cardPresent = false;
        } else if (line.kind === 'card') {
            this.cardPresent = true;
            this.cardId = line.id;
        }
        for (const w of [...this.waiters]) w(line);
    }

    /** Wait for the first line accepted by `match` (undefined on timeout) */
    private waitFor<T>(
        match: (line: GdWriterLine) => T | undefined,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<T | undefined> {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(abortError());
            const finish = (fn: () => void) => {
                clearTimeout(timer);
                this.waiters.delete(waiter);
                signal?.removeEventListener('abort', onAbort);
                fn();
            };
            const waiter = (line: GdWriterLine) => {
                const result = match(line);
                if (result !== undefined) finish(() => resolve(result));
            };
            const onAbort = () => finish(() => reject(abortError()));
            const timer = setTimeout(() => finish(() => resolve(undefined)), timeoutMs);
            this.waiters.add(waiter);
            signal?.addEventListener('abort', onAbort);
        });
    }

    /**
     * Resolve as soon as a badge lies on the writer. The writer announces a
     * badge when it is put down, so if it already lies there the user has to
     * lift it and put it back.
     */
    async waitForCard(timeoutMs: number, signal?: AbortSignal): Promise<string> {
        if (this.cardPresent) return this.cardId;
        const id = await this.waitFor(l => (l.kind === 'card' ? l.id : undefined), timeoutMs, signal);
        if (id === undefined) {
            throw new Error(`No badge found on the writer (${Math.round(timeoutMs / 1000)} s)`);
        }
        return id;
    }

    /**
     * Wait until the writer has been quiet for `quietMs` (at most `maxMs`).
     * Right after detecting a badge the writer keeps talking to it for a
     * moment; data sent during that time is ignored.
     */
    async waitForQuiet(quietMs: number, maxMs: number, signal?: AbortSignal): Promise<void> {
        const start = Date.now();
        while (Date.now() - this.lastLineAt < quietMs && Date.now() - start < maxMs) {
            if (signal?.aborted) throw abortError();
            await sleep(50);
        }
        if (this.debug) console.log(`[GD writer] quiet after ${Date.now() - start} ms`);
    }

    private async write(bytes: Uint8Array) {
        const writable = this.port.writable;
        if (!writable) throw new Error('The writer was disconnected');
        const w = writable.getWriter();
        try {
            await w.write(bytes);
        } finally {
            w.releaseLock();
        }
    }

    /**
     * Send one image. `onProgress(sentPieces, totalPieces)` is called after
     * every piece. Resolves once all data has left the computer.
     */
    async sendImage(
        model: GdWriterModel,
        pixels: Uint8Array,
        onProgress?: (sent: number, total: number) => void,
        signal?: AbortSignal,
    ) {
        if (!this.cardPresent) throw new Error('No badge on the writer');

        await this.write(new TextEncoder().encode(model.header));
        await sleep(200);

        const total = Math.ceil(pixels.length / model.chunkSize);
        for (let i = 0; i < total; i++) {
            if (signal?.aborted) throw abortError();
            if (this.closed) throw new Error('The writer was disconnected');
            await this.write(pixels.subarray(i * model.chunkSize, (i + 1) * model.chunkSize));
            onProgress?.(i + 1, total);
            if (i < total - 1) await sleep(model.chunkDelayMs);
        }
    }

    /**
     * Wait for the writer to report "done". Calls `onTick(elapsedMs)` every
     * 100 ms for the countdown. Returns false if no "done" came in time.
     */
    async waitForDone(timeoutMs: number, onTick?: (elapsedMs: number) => void, signal?: AbortSignal): Promise<boolean> {
        const start = Date.now();
        const ticker = onTick ? setInterval(() => onTick(Date.now() - start), 100) : undefined;
        try {
            const done = await this.waitFor(l => (l.kind === 'done' ? true : undefined), timeoutMs, signal);
            return done === true;
        } finally {
            if (ticker) clearInterval(ticker);
        }
    }

    /** Stop listening and close the port */
    async close() {
        if (this.closed) return;
        this.closed = true;
        try { await this.reader?.cancel(); } catch { /* ignore */ }
        await this.readLoop?.catch(() => {});
        await this.port.close().catch(() => {});
    }
}
