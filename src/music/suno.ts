import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { ReadableStream as WebReadableStream } from 'node:stream/web';
import { createAudioResource, StreamType } from '@discordjs/voice';
import {
  AudioStreamPipeline,
  MusicError,
  MusicErrorCode,
  Track,
  TrackRequester,
} from './types';

export const SUNO_API_CLIP_BASE = 'https://studio-api.prod.suno.com/api/clip';
export const SUNO_API_RIGHTS = 'https://studio-api.prod.suno.com/api/mango/rights';

const SUNO_HOSTS = new Set([
  'suno.com',
  'www.suno.com',
  'suno.ai',
  'www.suno.ai',
  'app.suno.ai',
]);

const SUNO_UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SUNO_SONG_PATH_RE = new RegExp(`^/song/(${SUNO_UUID_PATTERN})/?$`, 'i');
const SUNO_SHORT_PATH_RE = /^\/s\/([A-Za-z0-9_-]{4,64})\/?$/;

const MAX_REDIRECT_HOPS = 5;
const MAX_TRACK_DURATION_SEC = 10800; // 3 hours
const DEFAULT_RESOLVE_TIMEOUT_MS = 15_000;
const DEFAULT_MUSIC_VOLUME_PERCENT = 40;
const MAX_STDERR_BYTES = 64 * 1024;
const SIGKILL_GRACE_MS = 2_000;
const HEADER_SNIFF_BYTES = 12;

const SUNO_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

export interface SunoDeps {
  fetchFn?: typeof fetch;
  spawnFn?: typeof spawn;
  ffmpegPath?: string;
  resolveTimeoutMs?: number;
}

export interface MangoRights {
  key: string;
  iv: string;
  glt: string;
}

interface RawSunoMediaUrl {
  url?: unknown;
  content_type?: unknown;
  delivery?: unknown;
}

interface RawSunoClipMetadata {
  duration?: unknown;
}

interface RawSunoClip {
  id?: unknown;
  title?: unknown;
  display_name?: unknown;
  handle?: unknown;
  image_url?: unknown;
  image_large_url?: unknown;
  media_urls?: unknown;
  metadata?: RawSunoClipMetadata;
}

interface ErrnoError extends Error {
  code?: string;
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function isSunoHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  return SUNO_HOSTS.has(normalized);
}

export function isSunoUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  return isSunoHost(parsed.hostname);
}

function extractClipIdFromUrl(parsed: URL): string | null {
  const match = SUNO_SONG_PATH_RE.exec(parsed.pathname);
  return match ? match[1].toLowerCase() : null;
}

function isSunoShortLink(parsed: URL): boolean {
  return SUNO_SHORT_PATH_RE.test(parsed.pathname);
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isExpectedTeardownError(err: ErrnoError): boolean {
  return (
    err.code === 'EPIPE'
    || err.code === 'ERR_STREAM_PREMATURE_CLOSE'
    || err.code === 'ERR_STREAM_DESTROYED'
    || err.name === 'AbortError'
  );
}

function appendBounded(current: string, chunk: Buffer, maxBytes: number): string {
  if (Buffer.byteLength(current, 'utf8') >= maxBytes) {
    return current;
  }
  const text = chunk.toString('utf8');
  const remaining = maxBytes - Buffer.byteLength(current, 'utf8');
  return current + text.slice(0, remaining);
}

function terminateChildProcess(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }

  const killTimer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Process already exited
      }
    }
  }, SIGKILL_GRACE_MS);

  if (typeof killTimer.unref === 'function') {
    killTimer.unref();
  }

  const clearKillTimer = () => clearTimeout(killTimer);
  proc.once('exit', clearKillTimer);
  proc.once('close', clearKillTimer);
}

type FetchInit = Parameters<typeof fetch>[1];
type FetchResponse = Awaited<ReturnType<typeof fetch>>;

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: FetchInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  keepSignalAfterHeaders = false,
): Promise<FetchResponse> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
    if (timedOut) {
      throw new MusicError(
        MusicErrorCode.TIMEOUT,
        'Timed out while loading that Suno track. Please try again.',
        `Suno request timed out after ${timeoutMs}ms: ${url}`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal && !keepSignalAfterHeaders) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function followSunoRedirects(
  currentUrl: string,
  hopsRemaining: number,
  method: 'HEAD' | 'GET',
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<string> {
  const parsed = new URL(currentUrl);
  if (!isSunoHost(parsed.hostname)) {
    throw new MusicError(
      MusicErrorCode.UNSUPPORTED_URL,
      'That Suno link redirected to an unsupported host.',
      `Unexpected Suno redirect host: ${parsed.hostname}`,
    );
  }

  const directId = extractClipIdFromUrl(parsed);
  if (directId) {
    return directId;
  }

  if (hopsRemaining <= 0) {
    throw new MusicError(
      MusicErrorCode.UNSUPPORTED_URL,
      'Could not resolve that Suno share link.',
      'Exceeded maximum redirects resolving Suno share link',
    );
  }

  const res = await fetchWithTimeout(
    fetchFn,
    currentUrl,
    {
      method,
      headers: { 'User-Agent': SUNO_USER_AGENT },
      redirect: 'manual',
    },
    timeoutMs,
  );

  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    if (!location) {
      throw new MusicError(
        MusicErrorCode.NOT_FOUND,
        'Could not resolve that Suno share link.',
        'Suno redirect response missing Location header',
      );
    }
    const nextUrl = new URL(location, currentUrl).toString();
    return followSunoRedirects(nextUrl, hopsRemaining - 1, method, fetchFn, timeoutMs);
  }

  if (res.status === 404) {
    throw new MusicError(
      MusicErrorCode.NOT_FOUND,
      'That Suno song was not found or is private.',
      `Suno share link returned HTTP 404: ${currentUrl}`,
    );
  }

  if (res.status === 403 || res.status === 429) {
    throw new MusicError(
      MusicErrorCode.RATE_LIMITED,
      'Suno temporarily rate-limited the bot. Please try again in a moment.',
      `Suno share link returned HTTP ${res.status}`,
    );
  }

  // Handle fetch implementations that auto-followed redirects despite redirect: 'manual'
  if (res.url && res.url !== currentUrl) {
    const finalParsed = new URL(res.url);
    if (isSunoHost(finalParsed.hostname)) {
      const finalId = extractClipIdFromUrl(finalParsed);
      if (finalId) {
        return finalId;
      }
    }
  }

  throw new MusicError(
    MusicErrorCode.NOT_FOUND,
    'Could not find a Suno song at that link.',
    `Suno share link did not resolve to a song URL (HTTP ${res.status})`,
  );
}

export async function resolveSunoClipId(
  rawUrl: string,
  deps?: SunoDeps,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new MusicError(
      MusicErrorCode.INVALID_QUERY,
      'The URL you provided is not valid.',
    );
  }

  if (!isSunoHost(parsed.hostname)) {
    throw new MusicError(
      MusicErrorCode.UNSUPPORTED_URL,
      'That URL is not a Suno link.',
    );
  }

  const directId = extractClipIdFromUrl(parsed);
  if (directId) {
    return directId;
  }

  if (!isSunoShortLink(parsed)) {
    throw new MusicError(
      MusicErrorCode.UNSUPPORTED_URL,
      'Only individual Suno song links (suno.com/song/... or suno.com/s/...) are supported.',
      `Unsupported Suno path: ${parsed.pathname}`,
    );
  }

  const fetchFn = deps?.fetchFn ?? fetch;
  const timeoutMs = deps?.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;

  try {
    return await followSunoRedirects(
      parsed.toString(),
      MAX_REDIRECT_HOPS,
      'HEAD',
      fetchFn,
      timeoutMs,
    );
  } catch (err) {
    if (err instanceof MusicError && (
      err.code === MusicErrorCode.NOT_FOUND
      || err.code === MusicErrorCode.RATE_LIMITED
      || err.code === MusicErrorCode.TIMEOUT
      || err.code === MusicErrorCode.UNSUPPORTED_URL
    )) {
      throw err;
    }
    return followSunoRedirects(
      parsed.toString(),
      MAX_REDIRECT_HOPS,
      'GET',
      fetchFn,
      timeoutMs,
    );
  }
}

export function pickSunoMediaUrl(mediaUrls: unknown): string | null {
  if (!Array.isArray(mediaUrls)) {
    return null;
  }

  const candidate = (mediaUrls as RawSunoMediaUrl[]).find((item) => {
    if (!item || !isHttpUrl(item.url)) {
      return false;
    }
    const contentType = typeof item.content_type === 'string'
      ? item.content_type.toLowerCase()
      : '';
    const delivery = typeof item.delivery === 'string'
      ? item.delivery.toLowerCase()
      : '';
    if (delivery && delivery !== 'progressive') {
      return false;
    }
    if (contentType.startsWith('video') || contentType === 'mp4') {
      return false;
    }
    try {
      const parsed = new URL(item.url);
      return parsed.protocol === 'https:';
    } catch {
      return false;
    }
  });

  return candidate && typeof candidate.url === 'string' ? candidate.url : null;
}

async function fetchSunoClip(
  clipId: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RawSunoClip> {
  const res = await fetchWithTimeout(
    fetchFn,
    `${SUNO_API_CLIP_BASE}/${clipId}`,
    {
      method: 'GET',
      headers: {
        'User-Agent': SUNO_USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        Origin: 'https://suno.com',
        Referer: `https://suno.com/song/${clipId}`,
      },
    },
    timeoutMs,
    signal,
  );

  if (res.status === 404) {
    throw new MusicError(
      MusicErrorCode.NOT_FOUND,
      'That Suno song was not found or is private.',
      `Suno clip API returned HTTP 404 for ${clipId}`,
    );
  }
  if (res.status === 403 || res.status === 429) {
    throw new MusicError(
      MusicErrorCode.RATE_LIMITED,
      'Suno temporarily rate-limited the bot. Please try again in a moment.',
      `Suno clip API returned HTTP ${res.status} for ${clipId}`,
    );
  }
  if (!res.ok) {
    throw new MusicError(
      MusicErrorCode.UNAVAILABLE,
      'Could not load that Suno track. Please try again later.',
      `Suno clip API returned HTTP ${res.status} for ${clipId}`,
    );
  }

  try {
    return (await res.json()) as RawSunoClip;
  } catch (err) {
    throw new MusicError(
      MusicErrorCode.YTDLP_ERROR,
      'Failed to parse Suno track information.',
      `Invalid Suno clip JSON: ${(err as Error).message}`,
    );
  }
}

export async function resolveSunoTrack(
  rawUrl: string,
  requester: TrackRequester,
  deps?: SunoDeps,
): Promise<Track> {
  const fetchFn = deps?.fetchFn ?? fetch;
  const timeoutMs = deps?.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;

  const clipId = await resolveSunoClipId(rawUrl, { fetchFn, resolveTimeoutMs: timeoutMs });
  const clip = await fetchSunoClip(clipId, fetchFn, timeoutMs);

  const mediaUrl = pickSunoMediaUrl(clip.media_urls);
  if (!mediaUrl) {
    throw new MusicError(
      MusicErrorCode.UNAVAILABLE,
      'That Suno track does not have a playable audio stream available.',
      `No progressive audio URL found in media_urls for clip ${clipId}`,
    );
  }

  const rawDuration = clip.metadata?.duration;
  const durationSec = typeof rawDuration === 'number' && Number.isFinite(rawDuration)
    ? Math.max(0, Math.round(rawDuration))
    : null;

  if (durationSec !== null && durationSec > MAX_TRACK_DURATION_SEC) {
    throw new MusicError(
      MusicErrorCode.DURATION_EXCEEDED,
      'Tracks longer than 3 hours are not supported.',
    );
  }

  const resolvedId = typeof clip.id === 'string' && clip.id.trim()
    ? clip.id.trim()
    : clipId;
  const title = typeof clip.title === 'string' && clip.title.trim()
    ? clip.title.trim()
    : 'Untitled Suno Track';
  const uploader = (typeof clip.display_name === 'string' && clip.display_name.trim())
    || (typeof clip.handle === 'string' && clip.handle.trim())
    || null;
  let thumbnailUrl: string | null = null;
  if (isHttpUrl(clip.image_large_url)) {
    thumbnailUrl = clip.image_large_url;
  } else if (isHttpUrl(clip.image_url)) {
    thumbnailUrl = clip.image_url;
  }

  return {
    id: resolvedId,
    title,
    url: `https://suno.com/song/${resolvedId}`,
    durationSec,
    isLive: false,
    uploader,
    thumbnailUrl,
    requestedById: requester.id,
    requestedByTag: requester.tag,
    source: 'suno',
    sunoMediaUrl: mediaUrl,
  };
}

export function unwrapMangoKey(
  wrappedB64: string,
  clipId: string,
  userKey: Buffer,
): Buffer {
  const buf = Buffer.from(wrappedB64, 'base64');
  if (buf.length <= 28) {
    throw new MusicError(
      MusicErrorCode.PIPELINE_ERROR,
      'Failed to decrypt Suno audio stream.',
      'Wrapped Mango key payload too short',
    );
  }
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(12, buf.length - 16);

  const decipher = crypto.createDecipheriv('aes-256-gcm', userKey, nonce);
  decipher.setAAD(Buffer.from(clipId, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function createMangoDecipher(
  clipId: string,
  rights: MangoRights,
): crypto.Decipher {
  const userKey = crypto.createHash('sha256').update(rights.glt, 'utf8').digest();
  const key = unwrapMangoKey(rights.key, clipId, userKey);
  const iv = unwrapMangoKey(rights.iv, clipId, userKey);
  return crypto.createDecipheriv('aes-128-ctr', key, iv);
}

export function isPlainAudioContainer(head: Buffer): boolean {
  if (head.length >= 8 && head.subarray(4, 8).equals(Buffer.from('ftyp'))) {
    return true; // MP4 / M4A
  }
  if (
    head.length >= 4
    && head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
  ) {
    return true; // WebM / Matroska
  }
  if (head.length >= 3 && head.subarray(0, 3).equals(Buffer.from('ID3'))) {
    return true; // MP3 with ID3 tag
  }
  if (head.length >= 4 && head.subarray(0, 4).equals(Buffer.from('OggS'))) {
    return true; // Ogg Opus / Vorbis
  }
  return false;
}

async function fetchMangoRights(
  clipId: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<MangoRights> {
  const res = await fetchWithTimeout(
    fetchFn,
    SUNO_API_RIGHTS,
    {
      method: 'POST',
      headers: {
        'User-Agent': SUNO_USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/json',
        Origin: 'https://suno.com',
        Referer: `https://suno.com/song/${clipId}`,
      },
      body: JSON.stringify({
        content_params: { content_id: clipId, content_type: 'clip' },
      }),
    },
    timeoutMs,
    signal,
  );

  if (res.status === 403 || res.status === 429) {
    throw new MusicError(
      MusicErrorCode.RATE_LIMITED,
      'Suno temporarily rate-limited the bot. Please try again in a moment.',
      `Suno rights API returned HTTP ${res.status}`,
    );
  }
  if (!res.ok) {
    throw new MusicError(
      MusicErrorCode.PIPELINE_ERROR,
      'Could not authorize playback for that Suno track.',
      `Suno rights API returned HTTP ${res.status}`,
    );
  }

  const data = (await res.json()) as Partial<MangoRights>;
  if (
    typeof data.key !== 'string'
    || typeof data.iv !== 'string'
    || typeof data.glt !== 'string'
    || !data.key
    || !data.iv
    || !data.glt
  ) {
    throw new MusicError(
      MusicErrorCode.PIPELINE_ERROR,
      'Could not decrypt that Suno track.',
      'Incomplete Mango rights response from Suno',
    );
  }

  return { key: data.key, iv: data.iv, glt: data.glt };
}

function toNodeReadable(body: unknown): Readable {
  if (body instanceof Readable) {
    return body;
  }
  return Readable.fromWeb(body as WebReadableStream<Uint8Array>);
}

async function pumpSunoStreamToFfmpeg(
  sourceStream: Readable,
  clipId: string,
  rightsPromise: Promise<MangoRights | null>,
  ffmpegStdin: Writable,
  isDestroyed: () => boolean,
  onRegisterDecipher: (decipher: crypto.Decipher) => void,
): Promise<void> {
  const iterator = sourceStream[Symbol.asyncIterator]();
  const initialChunks: Buffer[] = [];
  let initialBytes = 0;

  while (initialBytes < HEADER_SNIFF_BYTES) {
    // eslint-disable-next-line no-await-in-loop
    const next = await iterator.next();
    if (next.done) {
      break;
    }
    const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    initialChunks.push(buf);
    initialBytes += buf.length;
  }

  if (isDestroyed()) {
    return;
  }

  if (initialBytes === 0) {
    throw new MusicError(
      MusicErrorCode.PIPELINE_ERROR,
      'Suno returned an empty audio stream.',
      `Empty audio body for Suno clip ${clipId}`,
    );
  }

  const initialBuffer = Buffer.concat(initialChunks);
  let targetWritable: Writable = ffmpegStdin;
  let decipher: crypto.Decipher | null = null;

  if (!isPlainAudioContainer(initialBuffer)) {
    const rights = await rightsPromise;
    if (isDestroyed()) {
      return;
    }
    if (!rights) {
      throw new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Could not decrypt that Suno track.',
        `Encrypted Suno stream without rights for clip ${clipId}`,
      );
    }
    decipher = createMangoDecipher(clipId, rights);
    onRegisterDecipher(decipher);
    decipher.pipe(ffmpegStdin);
    targetWritable = decipher;
  }

  const writeChunk = (chunk: Buffer): Promise<void> => new Promise((resolve, reject) => {
    if (isDestroyed()) {
      resolve();
      return;
    }
    const canContinue = targetWritable.write(chunk);
    if (canContinue) {
      resolve();
      return;
    }
    const handlers: {
      drain?: () => void;
      error?: (err: Error) => void;
      close?: () => void;
    } = {};
    const cleanup = () => {
      if (handlers.drain) targetWritable.removeListener('drain', handlers.drain);
      if (handlers.error) targetWritable.removeListener('error', handlers.error);
      if (handlers.close) targetWritable.removeListener('close', handlers.close);
    };
    handlers.drain = () => {
      cleanup();
      resolve();
    };
    handlers.error = (err: Error) => {
      cleanup();
      reject(err);
    };
    handlers.close = () => {
      cleanup();
      resolve();
    };
    targetWritable.once('drain', handlers.drain);
    targetWritable.once('error', handlers.error);
    targetWritable.once('close', handlers.close);
  });

  await writeChunk(initialBuffer);

  while (!isDestroyed()) {
    // eslint-disable-next-line no-await-in-loop
    const next = await iterator.next();
    if (next.done) {
      break;
    }
    const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    // eslint-disable-next-line no-await-in-loop
    await writeChunk(buf);
  }

  if (!isDestroyed()) {
    targetWritable.end();
  }
}

export function createSunoAudioPipeline(
  track: Track,
  onPipelineError?: (error: MusicError) => void,
  deps?: SunoDeps,
  volumePercent: number = DEFAULT_MUSIC_VOLUME_PERCENT,
): AudioStreamPipeline {
  const spawnFn = deps?.spawnFn ?? spawn;
  const fetchFn = deps?.fetchFn ?? fetch;
  const ffmpegPath = deps?.ffmpegPath ?? 'ffmpeg';
  const timeoutMs = deps?.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', 'pipe:0',
    '-vn',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1',
  ];

  const ffmpegProcess = spawnFn(ffmpegPath, ffmpegArgs, {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  if (!ffmpegProcess.stdin || !ffmpegProcess.stdout) {
    terminateChildProcess(ffmpegProcess);
    throw new MusicError(
      MusicErrorCode.PIPELINE_ERROR,
      'Failed to initialize audio stream pipeline.',
      'Missing stdio pipe on ffmpeg child process',
    );
  }

  const abortController = new AbortController();
  let destroyed = false;
  let errorReported = false;
  let ffmpegStderr = '';
  let activeSourceStream: Readable | null = null;
  let activeDecipher: crypto.Decipher | null = null;

  const destroy = () => {
    if (destroyed) {
      return;
    }
    destroyed = true;

    abortController.abort();

    if (activeDecipher) {
      try {
        activeDecipher.unpipe(ffmpegProcess.stdin ?? undefined);
      } catch {
        // Ignore unpipe errors during teardown
      }
    }

    const streams = [
      activeSourceStream,
      activeDecipher,
      ffmpegProcess.stdin,
      ffmpegProcess.stdout,
      ffmpegProcess.stderr,
    ];
    streams.forEach((stream) => {
      try {
        if (stream && !stream.destroyed) {
          stream.destroy();
        }
      } catch {
        // Ignore stream destroy errors during teardown
      }
    });

    terminateChildProcess(ffmpegProcess);
  };

  const reportError = (error: MusicError) => {
    if (destroyed || errorReported) {
      return;
    }
    errorReported = true;
    destroy();
    if (onPipelineError) {
      onPipelineError(error);
    }
  };

  ffmpegProcess.stderr?.on('data', (chunk: Buffer) => {
    ffmpegStderr = appendBounded(ffmpegStderr, chunk, MAX_STDERR_BYTES);
  });

  ffmpegProcess.stdin.on('error', (err: ErrnoError) => {
    if (destroyed || isExpectedTeardownError(err)) {
      return;
    }
    reportError(
      new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Audio transcoding input failed.',
        `ffmpeg stdin error: ${err.message}`,
      ),
    );
  });

  ffmpegProcess.stdout.on('error', (err: ErrnoError) => {
    if (destroyed && isExpectedTeardownError(err)) {
      return;
    }
    reportError(
      new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Audio output stream failed.',
        `ffmpeg stdout error: ${err.message}`,
      ),
    );
  });

  ffmpegProcess.on('error', (err) => {
    reportError(
      new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Failed to start audio transcoder.',
        `ffmpeg spawn error: ${err.message}`,
      ),
    );
  });

  ffmpegProcess.on('close', (code) => {
    if (destroyed) {
      return;
    }
    if (code !== 0) {
      const detail = ffmpegStderr.trim() || `ffmpeg exited with code ${code ?? 'unknown'}`;
      reportError(
        new MusicError(
          MusicErrorCode.PIPELINE_ERROR,
          'Audio stream failed while playing.',
          detail,
        ),
      );
    }
  });

  const startStream = async () => {
    const clipId = track.id;
    let mediaUrl = track.sunoMediaUrl;
    if (!mediaUrl) {
      const clip = await fetchSunoClip(clipId, fetchFn, timeoutMs, abortController.signal);
      mediaUrl = pickSunoMediaUrl(clip.media_urls) ?? undefined;
      if (!mediaUrl) {
        throw new MusicError(
          MusicErrorCode.UNAVAILABLE,
          'That Suno track does not have a playable audio stream available.',
          `No progressive audio URL found for clip ${clipId}`,
        );
      }
    }

    let rightsError: unknown = null;
    const rightsPromise: Promise<MangoRights | null> = fetchMangoRights(
      clipId,
      fetchFn,
      timeoutMs,
      abortController.signal,
    ).catch((err) => {
      rightsError = err;
      return null;
    });

    const audioRes = await fetchWithTimeout(
      fetchFn,
      mediaUrl,
      {
        method: 'GET',
        headers: {
          'User-Agent': SUNO_USER_AGENT,
          Referer: `https://suno.com/song/${clipId}`,
        },
      },
      timeoutMs,
      abortController.signal,
      true,
    );

    if (destroyed) {
      return;
    }

    if (audioRes.status === 403 || audioRes.status === 429) {
      throw new MusicError(
        MusicErrorCode.RATE_LIMITED,
        'Suno temporarily rate-limited the bot. Please try again in a moment.',
        `Suno audio CDN returned HTTP ${audioRes.status}`,
      );
    }
    if (!audioRes.ok || !audioRes.body) {
      throw new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Failed to download Suno audio stream.',
        `Suno audio CDN returned HTTP ${audioRes.status}`,
      );
    }

    const sourceStream = toNodeReadable(audioRes.body);
    activeSourceStream = sourceStream;

    const guardedRightsPromise = rightsPromise.then((rights) => {
      if (!rights && rightsError) {
        throw rightsError;
      }
      return rights;
    });
    // Prevent unhandled rejection when the audio stream turns out to be unencrypted
    guardedRightsPromise.catch(() => {});

    await pumpSunoStreamToFfmpeg(
      sourceStream,
      clipId,
      guardedRightsPromise,
      ffmpegProcess.stdin!,
      () => destroyed,
      (decipher) => {
        activeDecipher = decipher;
        decipher.on('error', (err: ErrnoError) => {
          if (destroyed && isExpectedTeardownError(err)) {
            return;
          }
          reportError(
            new MusicError(
              MusicErrorCode.PIPELINE_ERROR,
              'Failed to decrypt Suno audio stream.',
              `Mango decipher error: ${err.message}`,
            ),
          );
        });
      },
    );
  };

  startStream().catch((err: unknown) => {
    if (destroyed || isAbortError(err)) {
      return;
    }
    if (err instanceof MusicError) {
      reportError(err);
      return;
    }
    reportError(
      new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Audio download stream interrupted.',
        `Suno stream error: ${(err as Error).message}`,
      ),
    );
  });

  const resource = createAudioResource(ffmpegProcess.stdout, {
    inputType: StreamType.Raw,
    inlineVolume: true,
    metadata: track,
  });

  const clampedVolume = Number.isFinite(volumePercent)
    ? Math.min(100, Math.max(0, Math.round(volumePercent)))
    : DEFAULT_MUSIC_VOLUME_PERCENT;
  resource.volume?.setVolume(clampedVolume / 100);

  return {
    resource,
    ffmpegProcess,
    destroy,
  };
}
