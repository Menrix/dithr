/**
 * Syncing from the browser (Chrome/Edge on a computer) with a USB NFC writer.
 *
 * Two kinds of writers are supported:
 *  - Good Display "DMPENRAB1" NFC Tag Writer: does all the NFC work itself,
 *    DITHR only sends the pixels (see plugins/GdNfcWriter.ts).
 *    Used for the badges it supports (GD_WRITER_MODELS).
 *  - PN532 USB modules: DITHR talks to the badge itself through the
 *    EinkIsoDep plugin, exactly like on Android.
 *
 * Used by the sync dialog and by the "Send via Mac" station.
 */
import { SyncStep } from '$lib/shared';
import { nearestPaletteIndex } from '$lib/image-encoder';
import { NfcEinkDevice } from '$lib/devices/NfcEinkDevice';
import { NfcFmscEinkDevice } from '$lib/devices/NfcFmscEinkDevice';
import { EinkIsoDep } from '../plugins/EinkIsoDep';
import { USB_SERIAL_FILTERS, isWebSerialAvailable } from '../plugins/EinkIsoDepWebSerial';
import {
    GD_WRITER_MODELS,
    GdNfcWriter,
    encodeForGdWriter,
    isGdWriterPort,
    type GdSerialPort,
    type GdWriterModel,
} from '../plugins/GdNfcWriter';

export type UsbSyncOptions = {
    /** May the browser's "choose serial port" window be shown? Needs a click. */
    allowPortPrompt: boolean;
    /** Called while waiting for the badge, with a short hint for the user */
    onWaiting: (hint: string) => void;
    /** How long to wait for the badge on the writer */
    cardTimeoutMs: number;
    signal?: AbortSignal;
};

/** After the transfer the official software waits 25 s for the badge */
const GD_REFRESH_MIN_MS = 25_000;
/** ...and we wait up to 10 s longer if the writer has not reported "done" yet */
const GD_REFRESH_EXTRA_MS = 10_000;

interface SerialWithPorts {
    getPorts(): Promise<GdSerialPort[]>;
    requestPort(options?: unknown): Promise<GdSerialPort>;
    addEventListener(type: 'disconnect', cb: (e: Event) => void): void;
}

function serial(): SerialWithPorts {
    return (navigator as unknown as { serial: SerialWithPorts }).serial;
}

function abortError(): Error {
    const e = new Error('Cancelled');
    e.name = 'AbortError';
    return e;
}

export function isAbortError(e: unknown): boolean {
    return (e as Error)?.name === 'AbortError';
}

export function gdWriterModelFor(device: NfcEinkDevice): GdWriterModel | undefined {
    return GD_WRITER_MODELS[device.deviceInfo.id];
}

// ------------------------------------------------------------ writer choice

let gdWriter: GdNfcWriter | null = null;
let disconnectListenerAdded = false;

/**
 * Find (or let the user choose) the writer for a badge the Good Display writer
 * supports. Returns the open writer, or null if another writer (PN532) is used.
 */
async function getGdWriter(allowPortPrompt: boolean): Promise<GdNfcWriter | null> {
    if (gdWriter?.isOpen) return gdWriter;
    gdWriter = null;

    const s = serial();
    const granted = await s.getPorts();
    let port = granted.find(isGdWriterPort);

    if (!port) {
        if (!allowPortPrompt) {
            // Station: no click available. Use a writer that was allowed before.
            if (granted.length > 0) return null;
            throw new Error('No USB NFC writer allowed yet. Press SYNC once on the Mac to choose the writer.');
        }
        const chosen = await s.requestPort({ filters: USB_SERIAL_FILTERS });
        if (!isGdWriterPort(chosen)) return null; // the PN532 path picks this port up
        port = chosen;
    }

    if (!disconnectListenerAdded) {
        disconnectListenerAdded = true;
        s.addEventListener('disconnect', (e) => {
            if (gdWriter && (e as unknown as { target: unknown }).target === gdWriter.port) {
                void gdWriter.close();
                gdWriter = null;
            }
        });
    }

    try {
        gdWriter = await GdNfcWriter.open(port);
    } catch (e) {
        throw new Error('The NFC writer could not be opened. Unplug it, plug it in again and retry. (' + (e as Error).message + ')');
    }
    try {
        gdWriter.debug = localStorage.getItem('dithr.writer.debug') === '1';
    } catch { /* no storage */ }
    return gdWriter;
}

// ------------------------------------------------------------- GD writer

async function syncWithGdWriter(
    writer: GdNfcWriter,
    device: NfcEinkDevice,
    model: GdWriterModel,
    imageData: ImageData,
    handler: SyncProgressHandler,
    options: UsbSyncOptions,
) {
    // Convert first: a wrong image size should fail before anything is sent
    const pixels = encodeForGdWriter(imageData, device.deviceInfo.hardwarePalette, model, nearestPaletteIndex);

    options.onWaiting('Place the badge on the writer. If it already lies there, lift it and put it back.');
    await writer.waitForCard(options.cardTimeoutMs, options.signal);

    // The writer keeps talking to the badge for a moment after detecting it:
    // wait until it is quiet, then send (like a person clicking "send")
    await writer.waitForQuiet(1500, 10_000, options.signal);
    if (!writer.cardPresent) throw new Error('The badge was removed from the writer');

    handler.switchStep(SyncStep.SENDING);
    await writer.sendImage(model, pixels, (sent, total) => handler.onTransferProgress(1, 1, sent, total), options.signal);

    handler.switchStep(SyncStep.REFRESHING);
    const countdown = (elapsed: number) => handler.onRefreshCountdown(GD_REFRESH_MIN_MS - elapsed);
    const start = Date.now();
    const done = await writer.waitForDone(GD_REFRESH_MIN_MS + GD_REFRESH_EXTRA_MS, countdown, options.signal);

    // Never finish before the time the official software waits: lifting the
    // badge too early would stop its refresh.
    let elapsed = Date.now() - start;
    while (elapsed < GD_REFRESH_MIN_MS) {
        if (options.signal?.aborted) throw abortError();
        countdown(elapsed);
        await new Promise(r => setTimeout(r, 100));
        elapsed = Date.now() - start;
    }
    if (!done) console.warn('[GD writer] no "done" message received, assuming the badge finished');

    handler.switchStep(SyncStep.FINISHED);
}

// ----------------------------------------------------------- PN532 writer

/** DITHR talks to the badge itself (same as on Android) */
async function syncWithIsoDep(
    device: NfcEinkDevice,
    imageData: ImageData,
    handler: SyncProgressHandler,
    options: UsbSyncOptions,
) {
    let tagHandle: { remove(): Promise<void> } | null = null;
    let tagTimeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    try {
        await EinkIsoDep.removeAllListeners();
        await EinkIsoDep.stopScanning().catch(() => {});

        await new Promise<void>((resolve, reject) => {
            if (options.signal?.aborted) return reject(abortError());
            onAbort = () => reject(abortError());
            options.signal?.addEventListener('abort', onAbort);

            tagTimeout = setTimeout(
                () => reject(new Error(`No badge found on the writer (${Math.round(options.cardTimeoutMs / 1000)} s)`)),
                options.cardTimeoutMs,
            );

            EinkIsoDep.addListener('onTagReady', async () => {
                clearTimeout(tagTimeout);
                try {
                    await EinkIsoDep.connect({ timeout: 10000 });
                    const hardwareConfig = device instanceof NfcFmscEinkDevice
                        ? await NfcFmscEinkDevice.getHardwareConfig()
                        : undefined;
                    handler.switchStep(SyncStep.SENDING);
                    await device.syncImage(hardwareConfig as EinkHardwareConfig, imageData, handler);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            }).then(h => { tagHandle = h; });

            options.onWaiting('Place the badge on the writer.');
            EinkIsoDep.startScanning().catch((e: Error) => reject(options.allowPortPrompt ? e : new Error(
                'The NFC writer on the Mac is not ready. Press SYNC once on the Mac to allow the writer. (' + e.message + ')',
            )));
        });
    } finally {
        clearTimeout(tagTimeout);
        if (onAbort) options.signal?.removeEventListener('abort', onAbort);
        await (tagHandle as { remove(): Promise<void> } | null)?.remove().catch(() => {});
        await EinkIsoDep.close().catch(() => {});
        await EinkIsoDep.stopScanning().catch(() => {});
    }
}

// ------------------------------------------------------------------ entry

/**
 * Write the image to the badge with the USB writer attached to this computer.
 * Resolves when the badge has finished, rejects with a readable error.
 */
export async function syncWithUsbWriter(
    device: NfcEinkDevice,
    imageData: ImageData,
    handler: SyncProgressHandler,
    options: UsbSyncOptions,
): Promise<void> {
    if (!isWebSerialAvailable()) {
        throw new Error('This browser has no Web Serial support. Please use Chrome or Edge.');
    }

    const model = gdWriterModelFor(device);
    if (model) {
        const writer = await getGdWriter(options.allowPortPrompt);
        if (writer) {
            return syncWithGdWriter(writer, device, model, imageData, handler, options);
        }
    }
    return syncWithIsoDep(device, imageData, handler, options);
}
