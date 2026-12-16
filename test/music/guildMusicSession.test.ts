import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  AudioPlayer,
  AudioPlayerStatus,
  AudioResource,
  VoiceConnection,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { Message } from 'discord.js';
import {
  GuildMusicSession,
  MAX_QUEUE_LENGTH,
} from '../../src/music/guildMusicSession';
import {
  AudioStreamPipeline,
  MusicError,
  MusicErrorCode,
  SessionState,
  Track,
} from '../../src/music/types';

class FakeVoiceConnection extends EventEmitter {
  public state: { status: VoiceConnectionStatus };

  public destroyCalls = 0;

  public subscribedPlayers: AudioPlayer[] = [];

  constructor(initialStatus = VoiceConnectionStatus.Ready) {
    super();
    this.state = { status: initialStatus };
  }

  public subscribe(player: AudioPlayer): void {
    this.subscribedPlayers.push(player);
  }

  public destroy(): void {
    this.destroyCalls += 1;
    this.state = { status: VoiceConnectionStatus.Destroyed };
    this.emit(VoiceConnectionStatus.Destroyed);
  }

  public transitionTo(status: VoiceConnectionStatus): void {
    this.state = { status };
    this.emit(status);
  }
}

class FakeAudioPlayer extends EventEmitter {
  public state: { status: AudioPlayerStatus } = { status: AudioPlayerStatus.Idle };

  public playedResources: Array<AudioResource<Track>> = [];

  public stopCalls = 0;

  public play(resource: AudioResource<Track>): void {
    this.playedResources.push(resource);
    this.state = { status: AudioPlayerStatus.Buffering };
  }

  public pause(): boolean {
    if (this.state.status !== AudioPlayerStatus.Playing) {
      return false;
    }
    this.state = { status: AudioPlayerStatus.Paused };
    this.emit(AudioPlayerStatus.Paused);
    return true;
  }

  public unpause(): boolean {
    if (this.state.status !== AudioPlayerStatus.Paused) {
      return false;
    }
    this.state = { status: AudioPlayerStatus.Playing };
    this.emit(AudioPlayerStatus.Playing);
    return true;
  }

  public stop(): boolean {
    this.stopCalls += 1;
    if (this.state.status === AudioPlayerStatus.Idle) {
      return false;
    }
    this.state = { status: AudioPlayerStatus.Idle };
    this.emit(AudioPlayerStatus.Idle);
    return true;
  }

  public simulatePlaying(): void {
    this.state = { status: AudioPlayerStatus.Playing };
    this.emit(AudioPlayerStatus.Playing);
  }

  public simulateTrackEnd(): void {
    this.state = { status: AudioPlayerStatus.Idle };
    this.emit(AudioPlayerStatus.Idle);
  }

  public simulateError(message: string): void {
    this.emit('error', new Error(message));
  }
}

interface FakePipelineRecord {
  track: Track;
  destroyCalls: number;
  volumeHistory: number[];
  triggerError: (err: MusicError) => void;
}

function createFakePipelineFactory() {
  const records: FakePipelineRecord[] = [];

  const factory = (
    track: Track,
    onPipelineError?: (error: MusicError) => void,
  ): AudioStreamPipeline => {
    const record: FakePipelineRecord = {
      track,
      destroyCalls: 0,
      volumeHistory: [],
      triggerError: (err: MusicError) => {
        if (onPipelineError) {
          onPipelineError(err);
        }
      },
    };
    records.push(record);

    const fakeVolume = {
      volume: 1,
      setVolume: (val: number) => {
        fakeVolume.volume = val;
        record.volumeHistory.push(val);
      },
    };

    return {
      resource: {
        metadata: track,
        volume: fakeVolume,
      } as unknown as AudioResource<Track>,
      ytdlpProcess: {} as ChildProcess,
      ffmpegProcess: {} as ChildProcess,
      destroy: () => {
        record.destroyCalls += 1;
      },
    };
  };

  return { factory, records };
}

function makeTrack(n: number): Track {
  return {
    id: `track-${n}`,
    title: `Song ${n}`,
    url: `https://www.youtube.com/watch?v=song${n}`,
    durationSec: 120 + n,
    isLive: false,
    uploader: `Artist ${n}`,
    thumbnailUrl: null,
    requestedById: 'user-1',
    requestedByTag: 'tester#0001',
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('GuildMusicSession', () => {
  it('starts first track immediately and plays subsequent tracks in FIFO order', () => {
    const conn = new FakeVoiceConnection();
    const player = new FakeAudioPlayer();
    const { factory, records } = createFakePipelineFactory();

    const session = new GuildMusicSession({
      guildId: 'g1',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn as unknown as VoiceConnection,
      player: player as unknown as AudioPlayer,
      createPipeline: factory,
      idleDisconnectMs: 5_000,
    });

    const t1 = makeTrack(1);
    const t2 = makeTrack(2);
    const t3 = makeTrack(3);

    assert.deepEqual(session.enqueue(t1), { startedImmediately: true, position: 0 });
    assert.equal(session.getState(), SessionState.LOADING);
    player.simulatePlaying();
    assert.equal(session.getState(), SessionState.PLAYING);

    assert.deepEqual(session.enqueue(t2), { startedImmediately: false, position: 1 });
    assert.deepEqual(session.enqueue(t3), { startedImmediately: false, position: 2 });

    assert.equal(records.length, 1);
    assert.equal(records[0].track.id, 'track-1');

    // Track 1 finishes -> Track 2 starts
    player.simulateTrackEnd();
    assert.equal(records[0].destroyCalls, 1);
    assert.equal(records.length, 2);
    assert.equal(records[1].track.id, 'track-2');
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-2');
    player.simulatePlaying();

    // Track 2 finishes -> Track 3 starts
    player.simulateTrackEnd();
    assert.equal(records[1].destroyCalls, 1);
    assert.equal(records.length, 3);
    assert.equal(records[2].track.id, 'track-3');
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-3');

    session.destroy();
  });

  it('enforces the 50-track queue cap with MusicErrorCode.QUEUE_FULL', () => {
    const conn = new FakeVoiceConnection();
    const player = new FakeAudioPlayer();
    const { factory } = createFakePipelineFactory();

    const session = new GuildMusicSession({
      guildId: 'g1',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn as unknown as VoiceConnection,
      player: player as unknown as AudioPlayer,
      createPipeline: factory,
    });

    session.enqueue(makeTrack(0)); // current track
    for (let i = 1; i <= MAX_QUEUE_LENGTH; i += 1) {
      const res = session.enqueue(makeTrack(i));
      assert.equal(res.startedImmediately, false);
      assert.equal(res.position, i);
    }

    assert.throws(
      () => session.enqueue(makeTrack(MAX_QUEUE_LENGTH + 1)),
      (err: unknown) => err instanceof MusicError
        && err.code === MusicErrorCode.QUEUE_FULL,
    );

    session.destroy();
  });

  it('supports pause, resume, and togglePause transitions', () => {
    const conn = new FakeVoiceConnection();
    const player = new FakeAudioPlayer();
    const { factory } = createFakePipelineFactory();

    const session = new GuildMusicSession({
      guildId: 'g1',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn as unknown as VoiceConnection,
      player: player as unknown as AudioPlayer,
      createPipeline: factory,
    });

    // Cannot pause before playing
    assert.equal(session.pause(), false);
    assert.equal(session.resume(), false);

    session.enqueue(makeTrack(1));
    assert.equal(session.pause(), false); // still LOADING
    player.simulatePlaying();

    assert.equal(session.pause(), true);
    assert.equal(session.getState(), SessionState.PAUSED);
    assert.equal(session.pause(), false);

    assert.equal(session.resume(), true);
    assert.equal(session.getState(), SessionState.PLAYING);
    assert.equal(session.resume(), false);

    // togglePause: PLAYING -> PAUSED returns true; PAUSED -> PLAYING returns false
    assert.equal(session.togglePause(), true);
    assert.equal(session.getState(), SessionState.PAUSED);
    assert.equal(session.togglePause(), false);
    assert.equal(session.getState(), SessionState.PLAYING);

    session.destroy();
  });

  it('skip advances exactly once from LOADING, PLAYING, and PAUSED without double-skipping', () => {
    const conn = new FakeVoiceConnection();
    const player = new FakeAudioPlayer();
    const { factory, records } = createFakePipelineFactory();

    const session = new GuildMusicSession({
      guildId: 'g1',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn as unknown as VoiceConnection,
      player: player as unknown as AudioPlayer,
      createPipeline: factory,
      idleDisconnectMs: 5_000,
    });

    assert.equal(session.skip(), null); // idle

    session.enqueue(makeTrack(1)); // LOADING
    session.enqueue(makeTrack(2));
    session.enqueue(makeTrack(3));
    session.enqueue(makeTrack(4));

    // Skip while LOADING
    const skipped1 = session.skip();
    assert.equal(skipped1?.id, 'track-1');
    assert.equal(records[0].destroyCalls, 1);
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-2');
    assert.equal(session.getSnapshot().queue.length, 2);

    // Skip while PLAYING
    player.simulatePlaying();
    const skipped2 = session.skip();
    assert.equal(skipped2?.id, 'track-2');
    assert.equal(records[1].destroyCalls, 1);
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-3');
    assert.equal(session.getSnapshot().queue.length, 1);

    // Skip while PAUSED
    player.simulatePlaying();
    session.pause();
    const skipped3 = session.skip();
    assert.equal(skipped3?.id, 'track-3');
    assert.equal(records[2].destroyCalls, 1);
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-4');
    assert.equal(session.getSnapshot().queue.length, 0);

    // Skip last track -> IDLE
    const skipped4 = session.skip();
    assert.equal(skipped4?.id, 'track-4');
    assert.equal(session.getState(), SessionState.IDLE);
    assert.equal(session.getSnapshot().currentTrack, null);

    session.destroy();
  });

  it('destroy cleans up pipeline, queue, connection, buttons, and invokes onDestroyed once', () => {
    const conn = new FakeVoiceConnection();
    const player = new FakeAudioPlayer();
    const { factory, records } = createFakePipelineFactory();
    const destroyedGuilds: string[] = [];

    let editCalls = 0;
    const fakeMessage = {
      id: 'msg-1',
      edit: async () => {
        editCalls += 1;
        return fakeMessage;
      },
    } as unknown as Message;

    const session = new GuildMusicSession({
      guildId: 'g1',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn as unknown as VoiceConnection,
      player: player as unknown as AudioPlayer,
      createPipeline: factory,
      onDestroyed: (gid) => destroyedGuilds.push(gid),
    });

    session.enqueue(makeTrack(1));
    session.enqueue(makeTrack(2));
    session.setNowPlayingMessage(fakeMessage);

    session.destroy();
    session.destroy(); // idempotent

    assert.equal(session.getState(), SessionState.DESTROYED);
    assert.equal(records[0].destroyCalls, 1);
    assert.equal(conn.destroyCalls, 1);
    assert.equal(session.getSnapshot().queue.length, 0);
    assert.equal(session.getSnapshot().currentTrack, null);
    assert.equal(editCalls, 1);
    assert.deepEqual(destroyedGuilds, ['g1']);
  });

  it('fires idle disconnect timer when idle and cancels it when a new track is enqueued', async () => {
    // 1. Timer fires
    const conn1 = new FakeVoiceConnection();
    const player1 = new FakeAudioPlayer();
    const { factory: factory1 } = createFakePipelineFactory();
    let destroyed1 = false;

    const session1 = new GuildMusicSession({
      guildId: 'g-idle',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn1 as unknown as VoiceConnection,
      player: player1 as unknown as AudioPlayer,
      createPipeline: factory1,
      idleDisconnectMs: 50,
      onDestroyed: () => { destroyed1 = true; },
    });

    session1.enqueue(makeTrack(1));
    player1.simulatePlaying();
    player1.simulateTrackEnd();
    assert.equal(session1.getState(), SessionState.IDLE);

    await wait(90);
    assert.equal(destroyed1, true);
    assert.equal(session1.getState(), SessionState.DESTROYED);

    // 2. Timer cancelled by new enqueue
    const conn2 = new FakeVoiceConnection();
    const player2 = new FakeAudioPlayer();
    const { factory: factory2 } = createFakePipelineFactory();
    let destroyed2 = false;

    const session2 = new GuildMusicSession({
      guildId: 'g-cancel',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn2 as unknown as VoiceConnection,
      player: player2 as unknown as AudioPlayer,
      createPipeline: factory2,
      idleDisconnectMs: 60,
      onDestroyed: () => { destroyed2 = true; },
    });

    session2.enqueue(makeTrack(1));
    player2.simulatePlaying();
    player2.simulateTrackEnd();
    assert.equal(session2.getState(), SessionState.IDLE);

    await wait(25);
    session2.enqueue(makeTrack(2));
    player2.simulatePlaying();

    await wait(70);
    assert.equal(destroyed2, false);
    assert.equal(session2.getState(), SessionState.PLAYING);

    session2.destroy();
  });

  it('skips errored track and trips circuit breaker after 3 consecutive errors', () => {
    const conn = new FakeVoiceConnection();
    const player = new FakeAudioPlayer();
    const { factory, records } = createFakePipelineFactory();
    let destroyed = false;

    const session = new GuildMusicSession({
      guildId: 'g-err',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn as unknown as VoiceConnection,
      player: player as unknown as AudioPlayer,
      createPipeline: factory,
      maxConsecutiveErrors: 3,
      onDestroyed: () => { destroyed = true; },
    });

    session.enqueue(makeTrack(1));
    session.enqueue(makeTrack(2));
    session.enqueue(makeTrack(3));
    session.enqueue(makeTrack(4));
    session.enqueue(makeTrack(5));

    // Error 1 -> advances to track 2
    records[0].triggerError(new MusicError(MusicErrorCode.PIPELINE_ERROR, 'boom 1'));
    assert.equal(destroyed, false);
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-2');

    // Track 2 plays successfully -> resets consecutive error counter to 0
    player.simulatePlaying();
    // Error 1 (after reset) via player error -> advances to track 3
    player.simulateError('stream died');
    assert.equal(destroyed, false);
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-3');

    // Error 2 -> advances to track 4
    records[2].triggerError(new MusicError(MusicErrorCode.PIPELINE_ERROR, 'boom 2'));
    assert.equal(destroyed, false);
    assert.equal(session.getSnapshot().currentTrack?.id, 'track-4');

    // Error 3 -> trips circuit breaker and destroys session
    records[3].triggerError(new MusicError(MusicErrorCode.PIPELINE_ERROR, 'boom 3'));
    assert.equal(destroyed, true);
    assert.equal(session.getState(), SessionState.DESTROYED);
    assert.equal(session.getSnapshot().queue.length, 0);
  });

  it('survives transient Disconnected -> Signalling reconnect and destroys on fatal disconnect', async () => {
    // 1. Transient reconnect survives
    const conn1 = new FakeVoiceConnection();
    const player1 = new FakeAudioPlayer();
    const { factory: factory1 } = createFakePipelineFactory();

    const session1 = new GuildMusicSession({
      guildId: 'g-reconn',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn1 as unknown as VoiceConnection,
      player: player1 as unknown as AudioPlayer,
      createPipeline: factory1,
      reconnectGraceMs: 80,
    });

    conn1.transitionTo(VoiceConnectionStatus.Disconnected);
    await wait(20);
    conn1.transitionTo(VoiceConnectionStatus.Signalling);
    await wait(90);
    assert.notEqual(session1.getState(), SessionState.DESTROYED);
    session1.destroy();

    // 2. Fatal disconnect without recovery destroys session
    const conn2 = new FakeVoiceConnection();
    const player2 = new FakeAudioPlayer();
    const { factory: factory2 } = createFakePipelineFactory();
    let destroyed2 = false;

    const session2 = new GuildMusicSession({
      guildId: 'g-fatal',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn2 as unknown as VoiceConnection,
      player: player2 as unknown as AudioPlayer,
      createPipeline: factory2,
      reconnectGraceMs: 50,
      onDestroyed: () => { destroyed2 = true; },
    });

    conn2.transitionTo(VoiceConnectionStatus.Disconnected);
    await wait(90);
    assert.equal(destroyed2, true);
    assert.equal(session2.getState(), SessionState.DESTROYED);
  });

  it('defaults music volume to 40%, clamps out-of-range values, and applies live setVolume updates', () => {
    const conn = new FakeVoiceConnection();
    const player = new FakeAudioPlayer();
    const { factory, records } = createFakePipelineFactory();

    const session = new GuildMusicSession({
      guildId: 'g-vol',
      voiceChannelId: 'vc1',
      textChannelId: 'tc1',
      connection: conn as unknown as VoiceConnection,
      player: player as unknown as AudioPlayer,
      createPipeline: factory,
    });

    assert.equal(session.getVolume(), 40);

    session.enqueue(makeTrack(1));
    session.enqueue(makeTrack(2));
    assert.deepEqual(records[0].volumeHistory, [0.4]);

    // Live volume update applies immediately to active track
    assert.equal(session.setVolume(65), 65);
    assert.equal(session.getVolume(), 65);
    assert.deepEqual(records[0].volumeHistory, [0.4, 0.65]);

    // Clamping bounds
    assert.equal(session.setVolume(150), 100);
    assert.equal(session.setVolume(-20), 0);
    assert.equal(session.setVolume(25), 25);

    // Next track inherits updated volume
    player.simulatePlaying();
    player.simulateTrackEnd();
    assert.equal(records.length, 2);
    assert.deepEqual(records[1].volumeHistory, [0.25]);

    session.destroy();
  });
});
