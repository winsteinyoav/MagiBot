import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import {
  createMangoDecipher,
  createSunoAudioPipeline,
  isPlainAudioContainer,
  isSunoUrl,
  MangoRights,
  pickSunoMediaUrl,
  resolveSunoClipId,
  resolveSunoTrack,
  SUNO_API_CLIP_BASE,
  SUNO_API_RIGHTS,
} from '../../src/music/suno';
import {
  createTrackAudioPipeline,
  MAX_TRACK_DURATION_SEC,
  resolveTrack,
} from '../../src/music/ytdlp';
import { MusicError, MusicErrorCode, Track } from '../../src/music/types';

interface FakeChildProcess extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killedSignals: Array<NodeJS.Signals | number | undefined>;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

function createFakeChildProcess(autoExitOnKill = true): FakeChildProcess {
  const proc = new EventEmitter() as FakeChildProcess;
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killedSignals = [];
  proc.kill = (signal?: NodeJS.Signals | number) => {
    proc.killedSignals.push(signal);
    if (autoExitOnKill && proc.exitCode === null && proc.signalCode === null) {
      proc.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      queueMicrotask(() => {
        proc.emit('exit', null, proc.signalCode);
        proc.emit('close', null, proc.signalCode);
      });
    }
    return true;
  };
  return proc;
}

const REQUESTER = { id: '123456789', tag: 'tester#0001' };
const SAMPLE_CLIP_ID = '860ccac0-c219-4e12-ab58-5046f59c8648';
const SAMPLE_MEDIA_URL = `https://d2lwuy8qc234o3.cloudfront.net/1/clip/${SAMPLE_CLIP_ID}.m4a`;

function wrapAesGcm(plaintext: Buffer, clipId: string, userKey: Buffer): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', userKey, nonce);
  cipher.setAAD(Buffer.from(clipId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ciphertext, tag]).toString('base64');
}

function encryptWithMango(
  plaintext: Buffer,
  clipId: string,
): { encrypted: Buffer; rights: MangoRights } {
  const glt = 'guest-listener-token-test-value';
  const userKey = crypto.createHash('sha256').update(glt, 'utf8').digest();
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);

  const cipher = crypto.createCipheriv('aes-128-ctr', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  return {
    encrypted,
    rights: {
      key: wrapAesGcm(key, clipId, userKey),
      iv: wrapAesGcm(iv, clipId, userKey),
      glt,
    },
  };
}

function makeFakeResponse(
  status: number,
  options: {
    json?: unknown;
    headers?: Record<string, string>;
    body?: Readable | null;
    url?: string;
  } = {},
): Response {
  const headersMap = new Map<string, string>();
  Object.entries(options.headers ?? {}).forEach(([k, v]) => {
    headersMap.set(k.toLowerCase(), v);
  });

  return {
    ok: status >= 200 && status < 300,
    status,
    url: options.url ?? '',
    headers: {
      get: (name: string) => headersMap.get(name.toLowerCase()) ?? null,
    },
    body: options.body ?? null,
    json: async () => options.json,
  } as unknown as Response;
}

describe('isSunoUrl', () => {
  it('detects Suno song and short URLs across supported hosts', () => {
    assert.equal(isSunoUrl(`https://suno.com/song/${SAMPLE_CLIP_ID}`), true);
    assert.equal(isSunoUrl('https://suno.com/s/wxY1Yir9ubkqhEP0'), true);
    assert.equal(isSunoUrl(`https://www.suno.com/song/${SAMPLE_CLIP_ID}?sh=abc`), true);
    assert.equal(isSunoUrl(`https://app.suno.ai/song/${SAMPLE_CLIP_ID}`), true);
  });

  it('rejects non-Suno URLs, plain search queries, and non-HTTP schemes', () => {
    assert.equal(isSunoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), false);
    assert.equal(isSunoUrl('https://not-suno.com/song/123'), false);
    assert.equal(isSunoUrl('suno.com/s/abc'), false);
    assert.equal(isSunoUrl('lofi beats'), false);
    assert.equal(isSunoUrl('ftp://suno.com/s/abc'), false);
  });
});

describe('resolveSunoClipId', () => {
  it('extracts clip UUID directly from /song/ URLs without calling fetch', async () => {
    let fetchCalled = false;
    const fetchFn = (async () => {
      fetchCalled = true;
      return makeFakeResponse(200);
    }) as unknown as typeof fetch;

    const id = await resolveSunoClipId(
      `https://suno.com/song/${SAMPLE_CLIP_ID.toUpperCase()}?sh=wxY1Yir9ubkqhEP0`,
      { fetchFn },
    );

    assert.equal(id, SAMPLE_CLIP_ID);
    assert.equal(fetchCalled, false);
  });

  it('resolves /s/ short links by following Suno redirects', async () => {
    const requestedUrls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === 'https://suno.com/s/wxY1Yir9ubkqhEP0') {
        return makeFakeResponse(307, {
          headers: {
            location: `/song/${SAMPLE_CLIP_ID}?sh=wxY1Yir9ubkqhEP0`,
          },
        });
      }
      return makeFakeResponse(404);
    }) as unknown as typeof fetch;

    const id = await resolveSunoClipId('https://suno.com/s/wxY1Yir9ubkqhEP0', {
      fetchFn,
    });
    assert.equal(id, SAMPLE_CLIP_ID);
    assert.deepEqual(requestedUrls, ['https://suno.com/s/wxY1Yir9ubkqhEP0']);
  });

  it('rejects redirects to non-Suno hosts', async () => {
    const fetchFn = (async () => makeFakeResponse(302, {
      headers: { location: 'http://127.0.0.1/internal' },
    })) as unknown as typeof fetch;

    await assert.rejects(
      () => resolveSunoClipId('https://suno.com/s/evilRedirect', { fetchFn }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.UNSUPPORTED_URL,
    );
  });

  it('rejects unsupported Suno paths like playlists', async () => {
    await assert.rejects(
      () => resolveSunoClipId(`https://suno.com/playlist/${SAMPLE_CLIP_ID}`),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.UNSUPPORTED_URL,
    );
  });
});

describe('pickSunoMediaUrl', () => {
  it('picks progressive https audio URLs and ignores video or non-progressive entries', () => {
    const media = [
      {
        url: 'https://cdn.example/video.mp4',
        content_type: 'video/mp4',
        delivery: 'progressive',
      },
      {
        url: 'https://cdn.example/stream.m3u8',
        content_type: 'm4a-opus',
        delivery: 'hls',
      },
      {
        url: 'http://insecure.example/audio.m4a',
        content_type: 'm4a-opus',
        delivery: 'progressive',
      },
      {
        url: SAMPLE_MEDIA_URL,
        content_type: 'm4a-opus',
        delivery: 'progressive',
      },
    ];

    assert.equal(pickSunoMediaUrl(media), SAMPLE_MEDIA_URL);
    assert.equal(pickSunoMediaUrl([]), null);
  });
});

describe('resolveSunoTrack and resolveTrack routing', () => {
  it('resolves Suno short links via resolveTrack without spawning yt-dlp', async () => {
    let spawnCalled = false;
    const spawnFn = (() => {
      spawnCalled = true;
      return createFakeChildProcess() as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://suno.com/s/wxY1Yir9ubkqhEP0') {
        return makeFakeResponse(307, {
          headers: { location: `https://suno.com/song/${SAMPLE_CLIP_ID}` },
        });
      }
      if (url === `${SUNO_API_CLIP_BASE}/${SAMPLE_CLIP_ID}`) {
        return makeFakeResponse(200, {
          json: {
            id: SAMPLE_CLIP_ID,
            title: '  Hanukkah Song  ',
            display_name: 'yoav_winstein',
            image_large_url: `https://cdn2.suno.ai/image_large_${SAMPLE_CLIP_ID}.jpeg`,
            audio_url: 'https://studio-api.prod.suno.com/api/forbidden',
            media_urls: [
              {
                url: SAMPLE_MEDIA_URL,
                content_type: 'm4a-opus',
                delivery: 'progressive',
              },
            ],
            metadata: { duration: 238.36 },
          },
        });
      }
      return makeFakeResponse(404);
    }) as unknown as typeof fetch;

    const track = await resolveTrack(
      'https://suno.com/s/wxY1Yir9ubkqhEP0',
      REQUESTER,
      { spawnFn, fetchFn },
    );

    assert.equal(spawnCalled, false);
    assert.deepEqual(track, {
      id: SAMPLE_CLIP_ID,
      title: 'Hanukkah Song',
      url: `https://suno.com/song/${SAMPLE_CLIP_ID}`,
      durationSec: 238,
      isLive: false,
      uploader: 'yoav_winstein',
      thumbnailUrl: `https://cdn2.suno.ai/image_large_${SAMPLE_CLIP_ID}.jpeg`,
      requestedById: REQUESTER.id,
      requestedByTag: REQUESTER.tag,
      source: 'suno',
      sunoMediaUrl: SAMPLE_MEDIA_URL,
    });
  });

  it('rejects tracks longer than 3 hours and maps 404/429 responses', async () => {
    const tooLongFetch = (async () => makeFakeResponse(200, {
      json: {
        id: SAMPLE_CLIP_ID,
        title: 'Marathon',
        media_urls: [{ url: SAMPLE_MEDIA_URL, content_type: 'm4a-opus', delivery: 'progressive' }],
        metadata: { duration: MAX_TRACK_DURATION_SEC + 5 },
      },
    })) as unknown as typeof fetch;

    await assert.rejects(
      () => resolveSunoTrack(`https://suno.com/song/${SAMPLE_CLIP_ID}`, REQUESTER, {
        fetchFn: tooLongFetch,
      }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.DURATION_EXCEEDED,
    );

    const notFoundFetch = (async () => makeFakeResponse(404)) as unknown as typeof fetch;
    await assert.rejects(
      () => resolveSunoTrack(`https://suno.com/song/${SAMPLE_CLIP_ID}`, REQUESTER, {
        fetchFn: notFoundFetch,
      }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.NOT_FOUND,
    );

    const rateLimitFetch = (async () => makeFakeResponse(429)) as unknown as typeof fetch;
    await assert.rejects(
      () => resolveSunoTrack(`https://suno.com/song/${SAMPLE_CLIP_ID}`, REQUESTER, {
        fetchFn: rateLimitFetch,
      }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.RATE_LIMITED,
    );
  });
});

describe('Mango decryption helpers', () => {
  it('decrypts AES-GCM wrapped key/IV and AES-CTR payload back to plaintext', () => {
    const plain = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x1c]),
      Buffer.from('ftypisom'),
      Buffer.from('sample opus audio payload bytes'),
    ]);
    const { encrypted, rights } = encryptWithMango(plain, SAMPLE_CLIP_ID);

    assert.equal(isPlainAudioContainer(plain), true);
    assert.equal(isPlainAudioContainer(encrypted), false);

    const decipher = createMangoDecipher(SAMPLE_CLIP_ID, rights);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    assert.deepEqual(decrypted, plain);
  });
});

describe('createSunoAudioPipeline and createTrackAudioPipeline routing', () => {
  function makeSunoTrack(overrides: Partial<Track> = {}): Track {
    return {
      id: SAMPLE_CLIP_ID,
      title: 'Hanukkah Song',
      url: `https://suno.com/song/${SAMPLE_CLIP_ID}`,
      durationSec: 238,
      isLive: false,
      uploader: 'yoav_winstein',
      thumbnailUrl: null,
      requestedById: REQUESTER.id,
      requestedByTag: REQUESTER.tag,
      source: 'suno',
      sunoMediaUrl: SAMPLE_MEDIA_URL,
      ...overrides,
    };
  }

  it('streams Mango-encrypted Suno audio through decipher into ffmpeg without spawning yt-dlp', async () => {
    const plainAudio = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x1c]),
      Buffer.from('ftypisom'),
      crypto.randomBytes(2048),
    ]);
    const { encrypted, rights } = encryptWithMango(plainAudio, SAMPLE_CLIP_ID);

    const ffmpegProc = createFakeChildProcess();
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts?: SpawnOptions }> = [];
    const spawnFn = ((cmd: string, args: readonly string[], opts?: SpawnOptions) => {
      spawnCalls.push({ cmd, args, opts });
      return ffmpegProc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === SUNO_API_RIGHTS) {
        return makeFakeResponse(200, { json: rights });
      }
      if (url === SAMPLE_MEDIA_URL) {
        // Chunk stream across small pieces to exercise header sniffing + streaming decrypt
        const chunks = [
          encrypted.subarray(0, 5),
          encrypted.subarray(5, 20),
          encrypted.subarray(20),
        ];
        return makeFakeResponse(200, { body: Readable.from(chunks) });
      }
      return makeFakeResponse(404);
    }) as unknown as typeof fetch;

    const receivedChunks: Buffer[] = [];
    const stdinEnded = new Promise<void>((resolve) => {
      ffmpegProc.stdin.on('data', (chunk: Buffer) => receivedChunks.push(chunk));
      ffmpegProc.stdin.on('end', () => resolve());
    });

    const reportedErrors: MusicError[] = [];
    const pipeline = createTrackAudioPipeline(
      makeSunoTrack(),
      (err) => reportedErrors.push(err),
      { spawnFn, fetchFn },
      65,
    );

    await stdinEnded;

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, 'ffmpeg');
    assert.equal(spawnCalls[0].opts?.shell, false);
    assert.equal(pipeline.ytdlpProcess, undefined);
    assert.equal(pipeline.resource.volume?.volume, 0.65);
    assert.equal(reportedErrors.length, 0);
    assert.deepEqual(Buffer.concat(receivedChunks), plainAudio);

    pipeline.destroy();
    assert.deepEqual(ffmpegProc.killedSignals, ['SIGTERM']);
  });

  it('passes unencrypted M4A streams straight through even if rights request fails', async () => {
    const plainAudio = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x1c]),
      Buffer.from('ftypisom'),
      Buffer.from('unencrypted-audio-data'),
    ]);

    const ffmpegProc = createFakeChildProcess();
    const spawnFn = (() => ffmpegProc as unknown as ChildProcess) as unknown as typeof import('node:child_process').spawn;

    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === SUNO_API_RIGHTS) {
        return makeFakeResponse(500);
      }
      if (url === SAMPLE_MEDIA_URL) {
        return makeFakeResponse(200, { body: Readable.from([plainAudio]) });
      }
      return makeFakeResponse(404);
    }) as unknown as typeof fetch;

    const receivedChunks: Buffer[] = [];
    const stdinEnded = new Promise<void>((resolve) => {
      ffmpegProc.stdin.on('data', (chunk: Buffer) => receivedChunks.push(chunk));
      ffmpegProc.stdin.on('end', () => resolve());
    });

    const reportedErrors: MusicError[] = [];
    const pipeline = createSunoAudioPipeline(
      makeSunoTrack(),
      (err) => reportedErrors.push(err),
      { spawnFn, fetchFn },
    );

    await stdinEnded;

    assert.equal(reportedErrors.length, 0);
    assert.deepEqual(Buffer.concat(receivedChunks), plainAudio);

    pipeline.destroy();
  });

  it('reports RATE_LIMITED and tears down ffmpeg when Suno CDN returns 429', async () => {
    const ffmpegProc = createFakeChildProcess();
    const spawnFn = (() => ffmpegProc as unknown as ChildProcess) as unknown as typeof import('node:child_process').spawn;

    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === SUNO_API_RIGHTS) {
        return makeFakeResponse(429);
      }
      return makeFakeResponse(429);
    }) as unknown as typeof fetch;

    const errorPromise = new Promise<MusicError>((resolve) => {
      createSunoAudioPipeline(
        makeSunoTrack(),
        (err) => resolve(err),
        { spawnFn, fetchFn },
      );
    });

    const err = await errorPromise;
    assert.equal(err.code, MusicErrorCode.RATE_LIMITED);
    assert.ok(ffmpegProc.killedSignals.includes('SIGTERM'));
  });
});
