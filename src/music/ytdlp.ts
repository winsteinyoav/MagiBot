import { ChildProcess, spawn } from 'node:child_process';
import { createAudioResource, StreamType } from '@discordjs/voice';
import {
  AudioStreamPipeline,
  MusicError,
  MusicErrorCode,
  Track,
  TrackRequester,
} from './types';
import {
  createSunoAudioPipeline,
  isSunoUrl,
  resolveSunoTrack,
} from './suno';

export const MAX_QUERY_LENGTH = 500;
export const MAX_TRACK_DURATION_SEC = 10800; // 3 hours
export const RESOLVE_TIMEOUT_MS = 15_000;
export const MAX_STDOUT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MUSIC_VOLUME_PERCENT = 40;
const MAX_STDERR_BYTES = 64 * 1024; // 64 KiB
const SIGKILL_GRACE_MS = 2_000;

export interface YtdlpDeps {
  spawnFn?: typeof spawn;
  fetchFn?: typeof fetch;
  ytdlpPath?: string;
  ffmpegPath?: string;
  resolveTimeoutMs?: number;
}

interface RawYtdlpEntry {
  id?: unknown;
  title?: unknown;
  webpage_url?: unknown;
  original_url?: unknown;
  url?: unknown;
  duration?: unknown;
  is_live?: unknown;
  live_status?: unknown;
  uploader?: unknown;
  channel?: unknown;
  thumbnail?: unknown;
  entries?: unknown;
}

function isPrivateOrReservedIpv4(
  octets: [number, number, number, number],
): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  return false;
}

function parseIpv4Octets(
  addr: string,
): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!match) {
    return null;
  }
  const nums = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function extractIpv4FromMappedIpv6(
  ipv6: string,
): [number, number, number, number] | null {
  let suffix: string | null = null;
  if (ipv6.startsWith('::ffff:')) {
    suffix = ipv6.slice('::ffff:'.length);
  } else if (ipv6.startsWith('0:0:0:0:0:ffff:')) {
    suffix = ipv6.slice('0:0:0:0:0:ffff:'.length);
  }
  if (suffix === null) {
    return null;
  }

  const dotted = parseIpv4Octets(suffix);
  if (dotted) {
    return dotted;
  }

  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
  if (!hexMatch) {
    return null;
  }
  const hi = parseInt(hexMatch[1], 16);
  const lo = parseInt(hexMatch[2], 16);
  return [
    Math.floor(hi / 256),
    hi % 256,
    Math.floor(lo / 256),
    lo % 256,
  ];
}

function isDisallowedHost(rawHostname: string): boolean {
  const host = rawHostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (!host) {
    return true;
  }

  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
  ) {
    return true;
  }

  if (host.includes(':')) {
    if (
      host === '::1'
      || host === '0:0:0:0:0:0:0:1'
      || host === '::'
      || host === '0:0:0:0:0:0:0:0'
    ) {
      return true;
    }
    if (/^fe[89ab][0-9a-f]:/.test(host) || /^f[cd][0-9a-f]{2}:/.test(host)) {
      return true;
    }
    if (host.startsWith('::ffff:') || host.startsWith('0:0:0:0:0:ffff:')) {
      const mapped = extractIpv4FromMappedIpv6(host);
      return mapped ? isPrivateOrReservedIpv4(mapped) : true;
    }
    return false;
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return isPrivateOrReservedIpv4(ipv4);
  }

  if (!host.includes('.')) {
    return true;
  }

  return false;
}

export function buildYtdlpTarget(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    throw new MusicError(
      MusicErrorCode.INVALID_QUERY,
      'Please provide a search query or a valid HTTP/HTTPS URL.',
    );
  }
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new MusicError(
      MusicErrorCode.INVALID_QUERY,
      `Query is too long (maximum ${MAX_QUERY_LENGTH} characters).`,
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new MusicError(
      MusicErrorCode.INVALID_QUERY,
      'Query contains invalid control characters.',
    );
  }

  if (trimmed.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new MusicError(
        MusicErrorCode.INVALID_QUERY,
        'The URL you provided is not valid.',
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new MusicError(
        MusicErrorCode.UNSUPPORTED_URL,
        'Only HTTP and HTTPS URLs are supported.',
      );
    }
    if (isDisallowedHost(parsed.hostname)) {
      throw new MusicError(
        MusicErrorCode.UNSUPPORTED_URL,
        'That URL host is not allowed.',
      );
    }
    return trimmed;
  }

  return `ytsearch1:${trimmed}`;
}

export function mapStderrToMusicError(
  stderr: string,
  exitCode: number | null,
): MusicError {
  const lower = stderr.toLowerCase();
  const detail = stderr.trim() || `yt-dlp exited with code ${exitCode ?? 'unknown'}`;

  if (
    lower.includes('sign in to confirm your age')
    || lower.includes('age-restricted')
    || lower.includes('age restricted')
  ) {
    return new MusicError(
      MusicErrorCode.AGE_RESTRICTED,
      'This track is age-restricted and cannot be played.',
      detail,
    );
  }
  if (
    lower.includes('not available in your country')
    || lower.includes('available in your country')
    || lower.includes('geo-restricted')
    || lower.includes('geo restricted')
    || lower.includes('blocked it in your country')
  ) {
    return new MusicError(
      MusicErrorCode.GEO_BLOCKED,
      'This track is blocked in the bot server region.',
      detail,
    );
  }
  if (
    lower.includes('429')
    || lower.includes('too many requests')
    || lower.includes('rate limit')
    || lower.includes('confirm you\u2019re not a bot')
    || lower.includes("confirm you're not a bot")
  ) {
    return new MusicError(
      MusicErrorCode.RATE_LIMITED,
      'YouTube temporarily rate-limited the bot. Please try again in a moment.',
      detail,
    );
  }
  if (
    lower.includes('private video')
    || lower.includes('video unavailable')
    || lower.includes('this video has been removed')
    || lower.includes('members-only')
    || lower.includes('join this channel to get access')
    || lower.includes('copyright claim')
    || lower.includes('premieres in')
  ) {
    return new MusicError(
      MusicErrorCode.UNAVAILABLE,
      'This track is unavailable, private, or members-only.',
      detail,
    );
  }
  if (lower.includes('unsupported url')) {
    return new MusicError(
      MusicErrorCode.UNSUPPORTED_URL,
      'That URL is not supported.',
      detail,
    );
  }
  if (lower.includes('is live') || lower.includes('live event will begin')) {
    return new MusicError(
      MusicErrorCode.LIVE_NOT_ALLOWED,
      'Livestreams are not supported.',
      detail,
    );
  }

  return new MusicError(
    MusicErrorCode.YTDLP_ERROR,
    'Could not load that track. Please try another link or search query.',
    detail,
  );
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

function appendBounded(current: string, chunk: Buffer, maxBytes: number): string {
  if (Buffer.byteLength(current, 'utf8') >= maxBytes) {
    return current;
  }
  const text = chunk.toString('utf8');
  const remaining = maxBytes - Buffer.byteLength(current, 'utf8');
  return current + text.slice(0, remaining);
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function parseTrackFromYtdlpJson(
  rawJson: string,
  target: string,
  requester: TrackRequester,
): Track {
  let parsed: RawYtdlpEntry;
  try {
    parsed = JSON.parse(rawJson) as RawYtdlpEntry;
  } catch (err) {
    throw new MusicError(
      MusicErrorCode.YTDLP_ERROR,
      'Failed to parse track information.',
      `Invalid yt-dlp JSON: ${(err as Error).message}`,
    );
  }

  let entry: RawYtdlpEntry | undefined = parsed;
  if (Array.isArray(parsed.entries)) {
    entry = (parsed.entries as Array<RawYtdlpEntry | null | undefined>).find(
      (item): item is RawYtdlpEntry => Boolean(item),
    );
    if (!entry) {
      throw new MusicError(
        MusicErrorCode.NOT_FOUND,
        'No matching track was found.',
      );
    }
  }

  const isLive = entry.is_live === true || entry.live_status === 'is_live';
  if (isLive) {
    throw new MusicError(
      MusicErrorCode.LIVE_NOT_ALLOWED,
      'Livestreams are not supported.',
    );
  }

  const durationSec = typeof entry.duration === 'number' && Number.isFinite(entry.duration)
    ? Math.max(0, Math.round(entry.duration))
    : null;

  if (durationSec !== null && durationSec > MAX_TRACK_DURATION_SEC) {
    throw new MusicError(
      MusicErrorCode.DURATION_EXCEEDED,
      'Tracks longer than 3 hours are not supported.',
    );
  }

  const webpageUrl = isHttpUrl(entry.webpage_url) ? entry.webpage_url : null;
  const originalUrl = isHttpUrl(entry.original_url) ? entry.original_url : null;
  const directUrl = isHttpUrl(entry.url) ? entry.url : null;
  const fallbackTarget = isHttpUrl(target) ? target : null;
  const resolvedUrl = webpageUrl ?? originalUrl ?? directUrl ?? fallbackTarget;

  if (!resolvedUrl) {
    throw new MusicError(
      MusicErrorCode.NOT_FOUND,
      'Could not determine a playable URL for that track.',
    );
  }

  const id = typeof entry.id === 'string' && entry.id
    ? entry.id
    : resolvedUrl;
  const title = typeof entry.title === 'string' && entry.title.trim()
    ? entry.title.trim()
    : 'Unknown Title';
  const uploader = (typeof entry.uploader === 'string' && entry.uploader.trim())
    || (typeof entry.channel === 'string' && entry.channel.trim())
    || null;
  const thumbnailUrl = isHttpUrl(entry.thumbnail) ? entry.thumbnail : null;

  return {
    id,
    title,
    url: resolvedUrl,
    durationSec,
    isLive: false,
    uploader,
    thumbnailUrl,
    requestedById: requester.id,
    requestedByTag: requester.tag,
  };
}

export async function resolveTrack(
  query: string,
  requester: TrackRequester,
  deps?: YtdlpDeps,
): Promise<Track> {
  const target = buildYtdlpTarget(query);
  if (isSunoUrl(target)) {
    return resolveSunoTrack(target, requester, {
      fetchFn: deps?.fetchFn,
      resolveTimeoutMs: deps?.resolveTimeoutMs,
    });
  }

  const spawnFn = deps?.spawnFn ?? spawn;
  const ytdlpPath = deps?.ytdlpPath ?? 'yt-dlp';
  const timeoutMs = deps?.resolveTimeoutMs ?? RESOLVE_TIMEOUT_MS;

  const args = [
    '--js-runtimes', 'node',
    '--dump-single-json',
    '--no-playlist',
    '--playlist-items', '1',
    '--no-warnings',
    '--no-progress',
    '--skip-download',
    '--socket-timeout', '10',
    '--',
    target,
  ];

  return new Promise<Track>((resolve, reject) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrText = '';
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const proc = spawnFn(ytdlpPath, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finishError = (error: MusicError) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      terminateChildProcess(proc);
      reject(error);
    };

    const finishSuccess = (track: Track) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      resolve(track);
    };

    timeoutHandle = setTimeout(() => {
      finishError(
        new MusicError(
          MusicErrorCode.TIMEOUT,
          'Timed out while searching for that track. Please try again.',
          `yt-dlp metadata lookup exceeded ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        finishError(
          new MusicError(
            MusicErrorCode.YTDLP_ERROR,
            'Track metadata response was unexpectedly large.',
            `yt-dlp stdout exceeded ${MAX_STDOUT_BYTES} bytes`,
          ),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrText = appendBounded(stderrText, chunk, MAX_STDERR_BYTES);
    });

    proc.on('error', (err) => {
      finishError(
        new MusicError(
          MusicErrorCode.YTDLP_ERROR,
          'Music lookup failed on the server. Please try again later.',
          `Failed to spawn yt-dlp: ${err.message}`,
        ),
      );
    });

    proc.on('close', (code) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        finishError(mapStderrToMusicError(stderrText, code));
        return;
      }

      const rawOutput = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (!rawOutput) {
        finishError(
          new MusicError(
            MusicErrorCode.NOT_FOUND,
            'No matching track was found.',
            'yt-dlp returned empty stdout',
          ),
        );
        return;
      }

      try {
        const track = parseTrackFromYtdlpJson(rawOutput, target, requester);
        finishSuccess(track);
      } catch (err) {
        if (err instanceof MusicError) {
          finishError(err);
        } else {
          finishError(
            new MusicError(
              MusicErrorCode.YTDLP_ERROR,
              'Could not parse track information.',
              (err as Error).message,
            ),
          );
        }
      }
    });
  });
}

interface ErrnoError extends Error {
  code?: string;
}

function isExpectedTeardownError(err: ErrnoError): boolean {
  return (
    err.code === 'EPIPE'
    || err.code === 'ERR_STREAM_PREMATURE_CLOSE'
    || err.code === 'ERR_STREAM_DESTROYED'
  );
}

export function createTrackAudioPipeline(
  track: Track,
  onPipelineError?: (error: MusicError) => void,
  deps?: YtdlpDeps,
  volumePercent: number = DEFAULT_MUSIC_VOLUME_PERCENT,
): AudioStreamPipeline {
  if (track.source === 'suno' || isSunoUrl(track.url)) {
    return createSunoAudioPipeline(
      track,
      onPipelineError,
      {
        fetchFn: deps?.fetchFn,
        spawnFn: deps?.spawnFn,
        ffmpegPath: deps?.ffmpegPath,
        resolveTimeoutMs: deps?.resolveTimeoutMs,
      },
      volumePercent,
    );
  }

  const spawnFn = deps?.spawnFn ?? spawn;
  const ytdlpPath = deps?.ytdlpPath ?? 'yt-dlp';
  const ffmpegPath = deps?.ffmpegPath ?? 'ffmpeg';

  const ytdlpArgs = [
    '--js-runtimes', 'node',
    '--no-playlist',
    '--no-warnings',
    '-q',
    '--no-progress',
    '-f', 'bestaudio[acodec=opus]/bestaudio/best',
    '-o', '-',
    '--',
    track.url,
  ];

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

  const ytdlpProcess = spawnFn(ytdlpPath, ytdlpArgs, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const ffmpegProcess = spawnFn(ffmpegPath, ffmpegArgs, {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  if (!ytdlpProcess.stdout || !ffmpegProcess.stdin || !ffmpegProcess.stdout) {
    terminateChildProcess(ytdlpProcess);
    terminateChildProcess(ffmpegProcess);
    throw new MusicError(
      MusicErrorCode.PIPELINE_ERROR,
      'Failed to initialize audio stream pipeline.',
      'Missing stdio pipe on yt-dlp or ffmpeg child process',
    );
  }

  let destroyed = false;
  let errorReported = false;
  let ytdlpStderr = '';
  let ffmpegStderr = '';

  const destroy = () => {
    if (destroyed) {
      return;
    }
    destroyed = true;

    try {
      ytdlpProcess.stdout?.unpipe(ffmpegProcess.stdin ?? undefined);
    } catch {
      // Ignore unpipe errors during teardown
    }

    const streams = [
      ytdlpProcess.stdout,
      ytdlpProcess.stderr,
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

    terminateChildProcess(ytdlpProcess);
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

  ytdlpProcess.stderr?.on('data', (chunk: Buffer) => {
    ytdlpStderr = appendBounded(ytdlpStderr, chunk, MAX_STDERR_BYTES);
  });

  ffmpegProcess.stderr?.on('data', (chunk: Buffer) => {
    ffmpegStderr = appendBounded(ffmpegStderr, chunk, MAX_STDERR_BYTES);
  });

  ytdlpProcess.stdout.on('error', (err: ErrnoError) => {
    if (destroyed && isExpectedTeardownError(err)) {
      return;
    }
    reportError(
      new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Audio download stream interrupted.',
        `yt-dlp stdout error: ${err.message}`,
      ),
    );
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

  ytdlpProcess.on('error', (err) => {
    reportError(
      new MusicError(
        MusicErrorCode.PIPELINE_ERROR,
        'Failed to start audio stream.',
        `yt-dlp spawn error: ${err.message}`,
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

  ytdlpProcess.on('close', (code) => {
    if (destroyed) {
      return;
    }
    if (code !== 0) {
      reportError(mapStderrToMusicError(ytdlpStderr, code));
    }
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

  ytdlpProcess.stdout.pipe(ffmpegProcess.stdin);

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
    ytdlpProcess,
    ffmpegProcess,
    destroy,
  };
}
