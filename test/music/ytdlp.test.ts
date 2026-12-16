import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  buildYtdlpTarget,
  createTrackAudioPipeline,
  MAX_QUERY_LENGTH,
  MAX_STDOUT_BYTES,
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

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 'abc123',
    title: 'Sample Song',
    url: 'https://www.youtube.com/watch?v=abc123',
    durationSec: 185,
    isLive: false,
    uploader: 'Sample Artist',
    thumbnailUrl: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
    requestedById: REQUESTER.id,
    requestedByTag: REQUESTER.tag,
    ...overrides,
  };
}

describe('buildYtdlpTarget', () => {
  it('accepts valid http and https URLs', () => {
    assert.equal(
      buildYtdlpTarget('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    );
    assert.equal(
      buildYtdlpTarget('  http://youtu.be/dQw4w9WgXcQ  '),
      'http://youtu.be/dQw4w9WgXcQ',
    );
  });

  it('prefixes plain search queries with ytsearch1:', () => {
    assert.equal(
      buildYtdlpTarget('  daft punk aerodynamic  '),
      'ytsearch1:daft punk aerodynamic',
    );
  });

  it('safely prefixes flag-like input with ytsearch1:', () => {
    assert.equal(
      buildYtdlpTarget('--exec "rm -rf /"'),
      'ytsearch1:--exec "rm -rf /"',
    );
    assert.equal(buildYtdlpTarget('-o /tmp/evil'), 'ytsearch1:-o /tmp/evil');
  });

  it('rejects disallowed URI schemes', () => {
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/song.mp3',
      'javascript://alert(1)',
      'gopher://example.com/1',
    ]) {
      assert.throws(
        () => buildYtdlpTarget(url),
        (err: unknown) => err instanceof MusicError
          && err.code === MusicErrorCode.UNSUPPORTED_URL,
      );
    }
  });

  it('rejects localhost, loopback, and link-local hosts', () => {
    for (const url of [
      'http://127.0.0.1/secret',
      'http://127.0.0.2:8080/a',
      'http://localhost/admin',
      'https://sub.localhost/test',
      'http://0.0.0.0:3000/',
      'http://[::1]/test',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:127.0.0.1]/test',
    ]) {
      assert.throws(
        () => buildYtdlpTarget(url),
        (err: unknown) => err instanceof MusicError
          && err.code === MusicErrorCode.UNSUPPORTED_URL,
      );
    }
  });

  it('rejects empty, malformed URL, control chars, and >500 char queries', () => {
    assert.throws(
      () => buildYtdlpTarget('   '),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.INVALID_QUERY,
    );
    assert.throws(
      () => buildYtdlpTarget('http://[broken'),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.INVALID_QUERY,
    );
    assert.throws(
      () => buildYtdlpTarget('bad\x00query'),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.INVALID_QUERY,
    );
    assert.throws(
      () => buildYtdlpTarget('a'.repeat(MAX_QUERY_LENGTH + 1)),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.INVALID_QUERY,
    );
    // Exact boundary succeeds
    assert.equal(
      buildYtdlpTarget('a'.repeat(MAX_QUERY_LENGTH)),
      `ytsearch1:${'a'.repeat(MAX_QUERY_LENGTH)}`,
    );
  });
});

describe('resolveTrack', () => {
  it('resolves single JSON object and passes -- separator with shell:false', async () => {
    const fakeProc = createFakeChildProcess();
    let capturedCmd = '';
    let capturedArgs: readonly string[] = [];
    let capturedOpts: SpawnOptions | undefined;

    const spawnFn = ((
      cmd: string,
      args: readonly string[],
      opts?: SpawnOptions,
    ) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedOpts = opts;
      queueMicrotask(() => {
        fakeProc.stdout.write(JSON.stringify({
          id: 'vid1',
          title: '  My Song  ',
          webpage_url: 'https://www.youtube.com/watch?v=vid1',
          duration: 214.6,
          is_live: false,
          uploader: 'Artist Channel',
          thumbnail: 'https://img.example/thumb.jpg',
        }));
        fakeProc.stdout.end();
        fakeProc.exitCode = 0;
        fakeProc.emit('close', 0, null);
      });
      return fakeProc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const track = await resolveTrack(
      'https://www.youtube.com/watch?v=vid1',
      REQUESTER,
      { spawnFn },
    );

    assert.equal(capturedCmd, 'yt-dlp');
    assert.equal(capturedOpts?.shell, false);
    const dashDashIdx = capturedArgs.indexOf('--');
    assert.ok(dashDashIdx >= 0);
    assert.equal(
      capturedArgs[dashDashIdx + 1],
      'https://www.youtube.com/watch?v=vid1',
    );
    assert.deepEqual(track, {
      id: 'vid1',
      title: 'My Song',
      url: 'https://www.youtube.com/watch?v=vid1',
      durationSec: 215,
      isLive: false,
      uploader: 'Artist Channel',
      thumbnailUrl: 'https://img.example/thumb.jpg',
      requestedById: REQUESTER.id,
      requestedByTag: REQUESTER.tag,
    });
  });

  it('extracts first non-null item from entries[]', async () => {
    const fakeProc = createFakeChildProcess();
    const spawnFn = (() => {
      queueMicrotask(() => {
        fakeProc.stdout.write(JSON.stringify({
          entries: [
            null,
            {
              id: 'search1',
              title: 'Search Result',
              webpage_url: 'https://www.youtube.com/watch?v=search1',
              duration: 90,
              channel: 'Fallback Channel',
            },
          ],
        }));
        fakeProc.stdout.end();
        fakeProc.exitCode = 0;
        fakeProc.emit('close', 0, null);
      });
      return fakeProc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const track = await resolveTrack('lofi beats', REQUESTER, { spawnFn });
    assert.equal(track.id, 'search1');
    assert.equal(track.uploader, 'Fallback Channel');
    assert.equal(track.durationSec, 90);
  });

  it('throws NOT_FOUND when entries is empty or stdout is empty', async () => {
    const emptyEntriesSpawn = (() => {
      const proc = createFakeChildProcess();
      queueMicrotask(() => {
        proc.stdout.write(JSON.stringify({ entries: [] }));
        proc.stdout.end();
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    await assert.rejects(
      () => resolveTrack('no match', REQUESTER, { spawnFn: emptyEntriesSpawn }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.NOT_FOUND,
    );

    const emptyStdoutSpawn = (() => {
      const proc = createFakeChildProcess();
      queueMicrotask(() => {
        proc.stdout.end();
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    await assert.rejects(
      () => resolveTrack('empty', REQUESTER, { spawnFn: emptyStdoutSpawn }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.NOT_FOUND,
    );
  });

  it('rejects livestreams (is_live or live_status)', async () => {
    for (const payload of [
      { id: 'live1', title: 'Live', webpage_url: 'https://youtu.be/live1', is_live: true },
      { id: 'live2', title: 'Live2', webpage_url: 'https://youtu.be/live2', live_status: 'is_live' },
    ]) {
      const spawnFn = (() => {
        const proc = createFakeChildProcess();
        queueMicrotask(() => {
          proc.stdout.write(JSON.stringify(payload));
          proc.stdout.end();
          proc.exitCode = 0;
          proc.emit('close', 0, null);
        });
        return proc as unknown as ChildProcess;
      }) as unknown as typeof import('node:child_process').spawn;

      await assert.rejects(
        () => resolveTrack('live', REQUESTER, { spawnFn }),
        (err: unknown) => err instanceof MusicError
          && err.code === MusicErrorCode.LIVE_NOT_ALLOWED,
      );
    }
  });

  it('rejects tracks exceeding 3 hours duration and allows exact 3 hours', async () => {
    const tooLongSpawn = (() => {
      const proc = createFakeChildProcess();
      queueMicrotask(() => {
        proc.stdout.write(JSON.stringify({
          id: 'long1',
          title: 'Too Long',
          webpage_url: 'https://youtu.be/long1',
          duration: MAX_TRACK_DURATION_SEC + 1,
        }));
        proc.stdout.end();
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    await assert.rejects(
      () => resolveTrack('long', REQUESTER, { spawnFn: tooLongSpawn }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.DURATION_EXCEEDED,
    );

    const exactLimitSpawn = (() => {
      const proc = createFakeChildProcess();
      queueMicrotask(() => {
        proc.stdout.write(JSON.stringify({
          id: 'exact',
          title: 'Exact 3h',
          webpage_url: 'https://youtu.be/exact',
          duration: MAX_TRACK_DURATION_SEC,
        }));
        proc.stdout.end();
        proc.exitCode = 0;
        proc.emit('close', 0, null);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const track = await resolveTrack('exact', REQUESTER, { spawnFn: exactLimitSpawn });
    assert.equal(track.durationSec, MAX_TRACK_DURATION_SEC);
  });

  it('maps yt-dlp stderr messages to specific MusicErrorCodes', async () => {
    const cases: Array<[string, MusicErrorCode]> = [
      ['ERROR: Sign in to confirm your age', MusicErrorCode.AGE_RESTRICTED],
      ['ERROR: Video is not available in your country', MusicErrorCode.GEO_BLOCKED],
      ['ERROR: HTTP Error 429: Too Many Requests', MusicErrorCode.RATE_LIMITED],
      ["ERROR: Sign in to confirm you're not a bot", MusicErrorCode.RATE_LIMITED],
      ['ERROR: Private video. Sign in if you have been granted access', MusicErrorCode.UNAVAILABLE],
      ['ERROR: Unsupported URL: https://example.com/nope', MusicErrorCode.UNSUPPORTED_URL],
      ['ERROR: This live event will begin in 2 hours', MusicErrorCode.LIVE_NOT_ALLOWED],
      ['ERROR: Something unexpected happened', MusicErrorCode.YTDLP_ERROR],
    ];

    for (const [stderrLine, expectedCode] of cases) {
      const spawnFn = (() => {
        const proc = createFakeChildProcess();
        queueMicrotask(() => {
          proc.stderr.write(stderrLine);
          proc.stderr.end();
          proc.exitCode = 1;
          proc.emit('close', 1, null);
        });
        return proc as unknown as ChildProcess;
      }) as unknown as typeof import('node:child_process').spawn;

      await assert.rejects(
        () => resolveTrack('query', REQUESTER, { spawnFn }),
        (err: unknown) => err instanceof MusicError && err.code === expectedCode,
        `Expected ${expectedCode} for stderr: ${stderrLine}`,
      );
    }
  });

  it('times out and terminates the child process', async () => {
    const hangingProc = createFakeChildProcess(true);
    const spawnFn = (() => hangingProc as unknown as ChildProcess) as unknown as typeof import('node:child_process').spawn;

    await assert.rejects(
      () => resolveTrack('slow track', REQUESTER, {
        spawnFn,
        resolveTimeoutMs: 40,
      }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.TIMEOUT,
    );

    assert.ok(hangingProc.killedSignals.includes('SIGTERM'));
  });

  it('aborts and kills child if stdout exceeds MAX_STDOUT_BYTES', async () => {
    const noisyProc = createFakeChildProcess(true);
    const spawnFn = (() => {
      queueMicrotask(() => {
        noisyProc.stdout.write(Buffer.alloc(MAX_STDOUT_BYTES + 1024, 0x61));
      });
      return noisyProc as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    await assert.rejects(
      () => resolveTrack('huge', REQUESTER, { spawnFn }),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.YTDLP_ERROR,
    );
    assert.ok(noisyProc.killedSignals.includes('SIGTERM'));
  });
});

describe('createTrackAudioPipeline', () => {
  it('spawns yt-dlp and ffmpeg with expected args and shell:false', () => {
    const calls: Array<{ cmd: string; args: readonly string[]; opts?: SpawnOptions }> = [];
    const ytdlpProc = createFakeChildProcess();
    const ffmpegProc = createFakeChildProcess();

    const spawnFn = ((
      cmd: string,
      args: readonly string[],
      opts?: SpawnOptions,
    ) => {
      calls.push({ cmd, args, opts });
      return (calls.length === 1 ? ytdlpProc : ffmpegProc) as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const track = makeTrack();
    const pipeline = createTrackAudioPipeline(track, undefined, { spawnFn });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].cmd, 'yt-dlp');
    assert.equal(calls[0].opts?.shell, false);
    assert.ok(calls[0].args.includes('--'));
    assert.equal(calls[0].args[calls[0].args.indexOf('--') + 1], track.url);
    assert.ok(calls[0].args.includes('--js-runtimes'));

    assert.equal(calls[1].cmd, 'ffmpeg');
    assert.equal(calls[1].opts?.shell, false);
    assert.ok(calls[1].args.includes('-f'));
    assert.ok(calls[1].args.includes('s16le'));
    assert.ok(calls[1].args.includes('48000'));
    assert.ok(calls[1].args.includes('pipe:0'));
    assert.ok(calls[1].args.includes('pipe:1'));
    assert.equal(pipeline.resource.metadata, track);
    assert.ok(pipeline.resource.volume);
    assert.equal(pipeline.resource.volume.volume, 0.4);

    pipeline.destroy();
  });

  it('applies custom volumePercent to the inline volume transformer', () => {
    const ytdlpProc = createFakeChildProcess();
    const ffmpegProc = createFakeChildProcess();
    let idx = 0;

    const spawnFn = (() => {
      idx += 1;
      return (idx === 1 ? ytdlpProc : ffmpegProc) as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const pipeline = createTrackAudioPipeline(makeTrack(), undefined, { spawnFn }, 75);
    assert.ok(pipeline.resource.volume);
    assert.equal(pipeline.resource.volume.volume, 0.75);

    pipeline.destroy();
  });

  it('destroy() is idempotent and terminates both child processes', () => {
    const ytdlpProc = createFakeChildProcess();
    const ffmpegProc = createFakeChildProcess();
    let idx = 0;

    const spawnFn = (() => {
      idx += 1;
      return (idx === 1 ? ytdlpProc : ffmpegProc) as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const pipeline = createTrackAudioPipeline(makeTrack(), undefined, { spawnFn });

    pipeline.destroy();
    pipeline.destroy();

    assert.deepEqual(ytdlpProc.killedSignals, ['SIGTERM']);
    assert.deepEqual(ffmpegProc.killedSignals, ['SIGTERM']);
    assert.equal(ytdlpProc.stdout.destroyed, true);
    assert.equal(ffmpegProc.stdin.destroyed, true);
    assert.equal(ffmpegProc.stdout.destroyed, true);
  });

  it('tolerates EPIPE on ffmpeg stdin and teardown errors without throwing or reporting errors', () => {
    const ytdlpProc = createFakeChildProcess();
    const ffmpegProc = createFakeChildProcess();
    let idx = 0;
    const reportedErrors: MusicError[] = [];

    const spawnFn = (() => {
      idx += 1;
      return (idx === 1 ? ytdlpProc : ffmpegProc) as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    const pipeline = createTrackAudioPipeline(
      makeTrack(),
      (err) => reportedErrors.push(err),
      { spawnFn },
    );

    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    ffmpegProc.stdin.emit('error', epipe);
    assert.equal(reportedErrors.length, 0);

    pipeline.destroy();
    ytdlpProc.stdout.emit('error', epipe);
    ffmpegProc.stdout.emit('error', epipe);
    assert.equal(reportedErrors.length, 0);
  });

  it('reports error and destroys both processes when yt-dlp exits non-zero', () => {
    const ytdlpProc = createFakeChildProcess();
    const ffmpegProc = createFakeChildProcess();
    let idx = 0;
    const reportedErrors: MusicError[] = [];

    const spawnFn = (() => {
      idx += 1;
      return (idx === 1 ? ytdlpProc : ffmpegProc) as unknown as ChildProcess;
    }) as unknown as typeof import('node:child_process').spawn;

    createTrackAudioPipeline(
      makeTrack(),
      (err) => reportedErrors.push(err),
      { spawnFn },
    );

    ytdlpProc.stderr.write('ERROR: HTTP Error 429: Too Many Requests');
    ytdlpProc.exitCode = 1;
    ytdlpProc.emit('close', 1, null);

    assert.equal(reportedErrors.length, 1);
    assert.equal(reportedErrors[0].code, MusicErrorCode.RATE_LIMITED);
    assert.ok(ffmpegProc.killedSignals.includes('SIGTERM'));
  });
});
