import { Readable } from 'node:stream';
import {
  AudioPlayer,
  AudioPlayerStatus,
  AudioResource,
  createAudioPlayer,
  createAudioResource,
  DiscordGatewayAdapterCreator,
  entersState,
  joinVoiceChannel,
  NoSubscriberBehavior,
  VoiceConnection,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { Client, Message, SendableChannels } from 'discord.js';
import { buildMusicControlRow, buildNowPlayingEmbed } from './embeds';
import {
  AudioStreamPipeline,
  MusicError,
  MusicErrorCode,
  SessionSnapshot,
  SessionState,
  Track,
} from './types';
import {
  createTrackAudioPipeline,
  DEFAULT_MUSIC_VOLUME_PERCENT,
} from './ytdlp';

export const MAX_QUEUE_LENGTH = 50;
export const IDLE_DISCONNECT_MS = 30_000;
export const VOICE_READY_TIMEOUT_MS = 15_000;
export const MAX_CONSECUTIVE_ERRORS = 3;
export const RECONNECT_GRACE_MS = 5_000;
export const DEFAULT_SFX_TIMEOUT_MS = 10_000;
export const MIN_MUSIC_VOLUME_PERCENT = 0;
export const MAX_MUSIC_VOLUME_PERCENT = 100;

function clampVolumePercent(volumePercent: number, fallback: number): number {
  if (!Number.isFinite(volumePercent)) {
    return fallback;
  }
  return Math.min(
    MAX_MUSIC_VOLUME_PERCENT,
    Math.max(MIN_MUSIC_VOLUME_PERCENT, Math.round(volumePercent)),
  );
}

export interface GuildMusicSessionOptions {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  adapterCreator?: DiscordGatewayAdapterCreator;
  client?: Client;
  onDestroyed?: (guildId: string) => void;
  connection?: VoiceConnection;
  player?: AudioPlayer;
  createPipeline?: (
    track: Track,
    onPipelineError?: (error: MusicError) => void,
  ) => AudioStreamPipeline;
  createSfxPlayer?: () => AudioPlayer;
  createSfxResource?: (sound: string | Readable) => AudioResource;
  idleDisconnectMs?: number;
  voiceReadyTimeoutMs?: number;
  reconnectGraceMs?: number;
  maxQueueLength?: number;
  maxConsecutiveErrors?: number;
  initialVolume?: number;
}

export class GuildMusicSession {
  public readonly guildId: string;

  public voiceChannelId: string;

  public textChannelId: string;

  private readonly client?: Client;

  private readonly onDestroyed?: (guildId: string) => void;

  private readonly connection: VoiceConnection;

  private readonly player: AudioPlayer;

  private readonly createPipeline: (
    track: Track,
    onPipelineError?: (error: MusicError) => void,
  ) => AudioStreamPipeline;

  private readonly createSfxPlayer: () => AudioPlayer;

  private readonly createSfxResource: (sound: string | Readable) => AudioResource;

  private readonly idleDisconnectMs: number;

  private readonly voiceReadyTimeoutMs: number;

  private readonly reconnectGraceMs: number;

  private readonly maxQueueLength: number;

  private readonly maxConsecutiveErrors: number;

  private state: SessionState = SessionState.IDLE;

  private currentTrack: Track | null = null;

  private queue: Track[] = [];

  private activePipeline: AudioStreamPipeline | null = null;

  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private consecutiveErrors = 0;

  private suppressNextIdle = false;

  private nowPlayingMessage: Message | null = null;

  private pausedForSfx = false;

  private activeSfxCleanup: ((shouldRestoreMusic: boolean) => void) | null = null;

  private volumePercent: number;

  constructor(options: GuildMusicSessionOptions) {
    this.guildId = options.guildId;
    this.voiceChannelId = options.voiceChannelId;
    this.textChannelId = options.textChannelId;
    this.client = options.client;
    this.onDestroyed = options.onDestroyed;
    this.createPipeline = options.createPipeline ?? createTrackAudioPipeline;
    this.createSfxPlayer = options.createSfxPlayer ?? (() => createAudioPlayer());
    this.createSfxResource = options.createSfxResource
      ?? ((sound: string | Readable) => {
        const resource = createAudioResource(sound, { inlineVolume: true });
        resource.volume?.setVolume(0.5);
        return resource;
      });
    this.idleDisconnectMs = options.idleDisconnectMs ?? IDLE_DISCONNECT_MS;
    this.voiceReadyTimeoutMs = options.voiceReadyTimeoutMs ?? VOICE_READY_TIMEOUT_MS;
    this.reconnectGraceMs = options.reconnectGraceMs ?? RECONNECT_GRACE_MS;
    this.maxQueueLength = options.maxQueueLength ?? MAX_QUEUE_LENGTH;
    this.maxConsecutiveErrors = options.maxConsecutiveErrors ?? MAX_CONSECUTIVE_ERRORS;
    this.volumePercent = clampVolumePercent(
      options.initialVolume ?? DEFAULT_MUSIC_VOLUME_PERCENT,
      DEFAULT_MUSIC_VOLUME_PERCENT,
    );

    if (options.connection) {
      this.connection = options.connection;
    } else if (options.adapterCreator) {
      this.connection = joinVoiceChannel({
        channelId: this.voiceChannelId,
        guildId: this.guildId,
        adapterCreator: options.adapterCreator,
        selfDeaf: true,
      });
    } else {
      throw new MusicError(
        MusicErrorCode.VOICE_CONNECTION_FAILED,
        'Could not initialize a voice connection.',
        'Either connection or adapterCreator must be provided to GuildMusicSession',
      );
    }

    this.player = options.player
      ?? createAudioPlayer({
        behaviors: {
          noSubscriber: NoSubscriberBehavior.Pause,
        },
      });

    this.connection.subscribe(this.player);
    this.attachConnectionListeners();
    this.attachPlayerListeners();
  }

  public getState(): SessionState {
    return this.state;
  }

  public getVolume(): number {
    return this.volumePercent;
  }

  public setVolume(volumePercent: number): number {
    const clamped = clampVolumePercent(volumePercent, this.volumePercent);
    this.volumePercent = clamped;
    this.activePipeline?.resource.volume?.setVolume(clamped / 100);
    return clamped;
  }

  public getSnapshot(): SessionSnapshot {
    return {
      guildId: this.guildId,
      voiceChannelId: this.voiceChannelId,
      textChannelId: this.textChannelId,
      state: this.state,
      currentTrack: this.currentTrack,
      queue: [...this.queue],
      isPaused: this.state === SessionState.PAUSED,
    };
  }

  public setVoiceChannelId(channelId: string): void {
    this.voiceChannelId = channelId;
  }

  public setTextChannelId(channelId: string): void {
    this.textChannelId = channelId;
  }

  public async waitUntilReady(): Promise<void> {
    if (this.state === SessionState.DESTROYED) {
      throw new MusicError(
        MusicErrorCode.VOICE_CONNECTION_FAILED,
        'Voice session is no longer active.',
      );
    }
    if (this.connection.state.status === VoiceConnectionStatus.Ready) {
      return;
    }
    try {
      await entersState(
        this.connection,
        VoiceConnectionStatus.Ready,
        this.voiceReadyTimeoutMs,
      );
    } catch (err) {
      this.destroy();
      throw new MusicError(
        MusicErrorCode.VOICE_CONNECTION_FAILED,
        'Could not connect to the voice channel in time. Please try again.',
        (err as Error).message,
      );
    }
  }

  public enqueue(track: Track): { startedImmediately: boolean; position: number } {
    if (this.state === SessionState.DESTROYED) {
      throw new MusicError(
        MusicErrorCode.VOICE_CONNECTION_FAILED,
        'Voice session is no longer active.',
      );
    }

    if (this.currentTrack === null && this.state === SessionState.IDLE) {
      this.startTrack(track);
      if (
        this.currentTrack !== track
        || this.getState() === SessionState.IDLE
        || this.getState() === SessionState.DESTROYED
      ) {
        throw new MusicError(
          MusicErrorCode.PIPELINE_ERROR,
          'Could not start audio playback for that track.',
        );
      }
      return { startedImmediately: true, position: 0 };
    }

    if (this.queue.length >= this.maxQueueLength) {
      throw new MusicError(
        MusicErrorCode.QUEUE_FULL,
        `The queue is full (maximum ${this.maxQueueLength} tracks).`,
      );
    }

    this.queue.push(track);
    return { startedImmediately: false, position: this.queue.length };
  }

  public skip(): Track | null {
    if (this.state === SessionState.DESTROYED || !this.currentTrack) {
      return null;
    }

    if (this.activeSfxCleanup) {
      this.activeSfxCleanup(false);
    }

    const skippedTrack = this.currentTrack;
    this.consecutiveErrors = 0;
    this.destroyCurrentPipeline();

    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.suppressNextIdle = true;
      this.player.stop(true);
    }

    this.playNext();
    return skippedTrack;
  }

  public pause(): boolean {
    if (this.state !== SessionState.PLAYING) {
      return false;
    }
    if (this.pausedForSfx) {
      this.pausedForSfx = false;
      this.state = SessionState.PAUSED;
      return true;
    }
    const paused = this.player.pause(true);
    if (paused) {
      this.state = SessionState.PAUSED;
    }
    return paused;
  }

  public resume(): boolean {
    if (this.state !== SessionState.PAUSED) {
      return false;
    }
    if (this.activeSfxCleanup !== null) {
      this.pausedForSfx = true;
      this.state = SessionState.PLAYING;
      return true;
    }
    const resumed = this.player.unpause();
    if (resumed) {
      this.state = SessionState.PLAYING;
    }
    return resumed;
  }

  public togglePause(): boolean {
    if (this.state === SessionState.PAUSED) {
      return !this.resume();
    }
    if (this.state === SessionState.PLAYING) {
      return this.pause();
    }
    return false;
  }

  public interruptWithSoundEffect(
    sound: string | Readable,
    timeoutMs: number = DEFAULT_SFX_TIMEOUT_MS,
  ): boolean {
    if (
      this.state === SessionState.DESTROYED
      || this.activeSfxCleanup !== null
      || this.connection.state.status === VoiceConnectionStatus.Destroyed
    ) {
      return false;
    }

    const shouldPauseMusic = this.state === SessionState.PLAYING
      || this.player.state.status === AudioPlayerStatus.Playing;

    if (shouldPauseMusic) {
      this.pausedForSfx = true;
      this.player.pause(true);
    }

    let sfxPlayer: AudioPlayer;
    let sfxResource: AudioResource;
    try {
      sfxPlayer = this.createSfxPlayer();
      sfxResource = this.createSfxResource(sound);
    } catch {
      if (this.pausedForSfx) {
        this.pausedForSfx = false;
        this.player.unpause();
      }
      return false;
    }

    let finished = false;
    let sfxTimer: ReturnType<typeof setTimeout> | null = null;

    const finishSfx = (shouldRestoreMusic: boolean): void => {
      if (finished) {
        return;
      }
      finished = true;

      if (sfxTimer) {
        clearTimeout(sfxTimer);
        sfxTimer = null;
      }
      if (this.activeSfxCleanup === finishSfx) {
        this.activeSfxCleanup = null;
      }

      sfxPlayer.removeAllListeners();
      try {
        sfxPlayer.stop(true);
      } catch {
        // Ignore SFX stop errors during teardown
      }

      const shouldUnpause = shouldRestoreMusic && this.pausedForSfx;
      this.pausedForSfx = false;

      if (
        this.state !== SessionState.DESTROYED
        && this.connection.state.status !== VoiceConnectionStatus.Destroyed
      ) {
        this.connection.subscribe(this.player);
        if (shouldUnpause) {
          this.player.unpause();
        }
      }
    };

    this.activeSfxCleanup = finishSfx;

    sfxTimer = setTimeout(() => {
      finishSfx(true);
    }, timeoutMs);
    if (typeof sfxTimer.unref === 'function') {
      sfxTimer.unref();
    }

    try {
      this.connection.subscribe(sfxPlayer);
      sfxPlayer.play(sfxResource);
    } catch {
      finishSfx(true);
      return false;
    }

    sfxPlayer.on(AudioPlayerStatus.Idle, () => {
      finishSfx(true);
    });
    sfxPlayer.on('error', () => {
      finishSfx(true);
    });

    return true;
  }

  public setNowPlayingMessage(message: Message, expectedTrack?: Track): void {
    if (
      this.state === SessionState.DESTROYED
      || this.state === SessionState.IDLE
      || (expectedTrack && this.currentTrack !== expectedTrack)
    ) {
      this.disableMessageButtons(message);
      return;
    }

    const previous = this.nowPlayingMessage;
    this.nowPlayingMessage = message;
    if (previous && previous.id !== message.id) {
      this.disableMessageButtons(previous);
    }
  }

  public detachNowPlayingMessage(messageId: string): void {
    if (this.nowPlayingMessage && this.nowPlayingMessage.id === messageId) {
      this.nowPlayingMessage = null;
    }
  }

  public refreshNowPlayingMessage(): void {
    if (
      !this.nowPlayingMessage
      || !this.currentTrack
      || this.state === SessionState.DESTROYED
      || this.state === SessionState.IDLE
    ) {
      return;
    }

    const isPaused = this.state === SessionState.PAUSED;
    const embed = buildNowPlayingEmbed(this.currentTrack, {
      isPaused,
      queueLength: this.queue.length,
    });
    const controls = buildMusicControlRow(this.guildId, { isPaused });
    this.nowPlayingMessage
      .edit({ embeds: [embed], components: [controls] })
      .catch(() => {});
  }

  public destroy(reason?: string): void {
    if (this.state === SessionState.DESTROYED) {
      return;
    }
    this.state = SessionState.DESTROYED;

    if (this.activeSfxCleanup) {
      this.activeSfxCleanup(false);
    }

    this.clearIdleTimer();
    this.queue = [];
    this.currentTrack = null;
    this.destroyCurrentPipeline();

    this.player.removeAllListeners();
    try {
      this.player.stop(true);
    } catch {
      // Ignore stop errors during teardown
    }

    this.connection.removeAllListeners();
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      try {
        this.connection.destroy();
      } catch {
        // Ignore connection destroy errors during teardown
      }
    }

    if (this.nowPlayingMessage) {
      const msgToDisable = this.nowPlayingMessage;
      this.nowPlayingMessage = null;
      this.disableMessageButtons(msgToDisable);
    }

    if (reason) {
      this.sendTextNotice(reason);
    }

    if (this.onDestroyed) {
      this.onDestroyed(this.guildId);
    }
  }

  private attachConnectionListeners(): void {
    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (this.state === SessionState.DESTROYED) {
        return;
      }
      try {
        await Promise.race([
          entersState(
            this.connection,
            VoiceConnectionStatus.Signalling,
            this.reconnectGraceMs,
          ),
          entersState(
            this.connection,
            VoiceConnectionStatus.Connecting,
            this.reconnectGraceMs,
          ),
        ]);
      } catch {
        this.destroy();
      }
    });

    this.connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.state !== SessionState.DESTROYED) {
        this.destroy();
      }
    });
  }

  private attachPlayerListeners(): void {
    this.player.on(AudioPlayerStatus.Playing, () => {
      if (this.state === SessionState.DESTROYED) {
        return;
      }
      this.clearIdleTimer();
      this.consecutiveErrors = 0;
      this.state = SessionState.PLAYING;
    });

    this.player.on(AudioPlayerStatus.Paused, () => {
      if (this.state === SessionState.DESTROYED || this.pausedForSfx) {
        return;
      }
      this.state = SessionState.PAUSED;
    });

    this.player.on(AudioPlayerStatus.Idle, () => {
      if (this.state === SessionState.DESTROYED) {
        return;
      }
      if (this.suppressNextIdle) {
        this.suppressNextIdle = false;
        return;
      }
      this.destroyCurrentPipeline();
      this.playNext();
    });

    this.player.on('error', (err) => {
      if (this.state === SessionState.DESTROYED) {
        return;
      }
      this.handleTrackFailure(err.message || 'Audio playback failed.');
    });
  }

  private startTrack(track: Track): void {
    this.clearIdleTimer();
    this.destroyCurrentPipeline();
    this.currentTrack = track;
    this.state = SessionState.LOADING;

    try {
      const pipeline = this.createPipeline(track, (pipelineError) => {
        if (this.activePipeline === pipeline && this.state !== SessionState.DESTROYED) {
          this.handleTrackFailure(pipelineError.userMessage);
        }
      });
      pipeline.resource.volume?.setVolume(this.volumePercent / 100);
      this.activePipeline = pipeline;
      this.player.play(pipeline.resource);
    } catch (err) {
      const message = err instanceof MusicError
        ? err.userMessage
        : 'Could not start audio stream.';
      this.handleTrackFailure(message);
    }
  }

  private playNext(): void {
    if (this.state === SessionState.DESTROYED) {
      return;
    }

    const nextTrack = this.queue.shift();
    if (!nextTrack) {
      this.currentTrack = null;
      this.state = SessionState.IDLE;
      if (this.nowPlayingMessage) {
        const msgToDisable = this.nowPlayingMessage;
        this.nowPlayingMessage = null;
        this.disableMessageButtons(msgToDisable);
      }
      this.scheduleIdleDisconnect();
      return;
    }

    this.startTrack(nextTrack);
    if (this.currentTrack === nextTrack && this.getState() !== SessionState.DESTROYED) {
      this.announceNowPlaying(nextTrack);
    }
  }

  private handleTrackFailure(reason: string): void {
    if (this.state === SessionState.DESTROYED) {
      return;
    }

    const failedTrack = this.currentTrack;
    this.currentTrack = null;
    this.destroyCurrentPipeline();

    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.suppressNextIdle = true;
      try {
        this.player.stop(true);
      } catch {
        this.suppressNextIdle = false;
      }
    }

    this.consecutiveErrors += 1;
    if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
      this.destroy(
        `Stopped playback after ${this.maxConsecutiveErrors} consecutive track errors.`,
      );
      return;
    }

    if (failedTrack) {
      this.sendTextNotice(
        `Skipped **${failedTrack.title}** due to a playback error: ${reason}`,
      );
    }

    this.playNext();
  }

  private destroyCurrentPipeline(): void {
    if (!this.activePipeline) {
      return;
    }
    const pipeline = this.activePipeline;
    this.activePipeline = null;
    try {
      pipeline.destroy();
    } catch {
      // Ignore pipeline destroy errors
    }
  }

  private scheduleIdleDisconnect(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.destroy('Left the voice channel due to inactivity.');
    }, this.idleDisconnectMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private disableMessageButtons(message: Message): void {
    const disabledRow = buildMusicControlRow(this.guildId, {
      isPaused: false,
      disabled: true,
    });
    message.edit({ components: [disabledRow] }).catch(() => {});
  }

  private async getTextChannel(): Promise<SendableChannels | null> {
    if (!this.client) {
      return null;
    }
    try {
      const channel = await this.client.channels.fetch(this.textChannelId);
      if (channel && channel.isSendable()) {
        return channel;
      }
    } catch {
      // Channel deleted or missing permissions
    }
    return null;
  }

  private sendTextNotice(content: string): void {
    this.sendTextNoticeAsync(content).catch(() => {});
  }

  private async sendTextNoticeAsync(content: string): Promise<void> {
    const channel = await this.getTextChannel();
    if (channel) {
      await channel.send(content);
    }
  }

  private announceNowPlaying(track: Track): void {
    this.announceNowPlayingAsync(track).catch(() => {});
  }

  private async announceNowPlayingAsync(track: Track): Promise<void> {
    const channel = await this.getTextChannel();
    if (!channel || this.getState() === SessionState.DESTROYED || this.currentTrack !== track) {
      return;
    }
    const embed = buildNowPlayingEmbed(track, {
      isPaused: false,
      queueLength: this.queue.length,
    });
    const controls = buildMusicControlRow(this.guildId, {
      isPaused: false,
    });
    const sentMessage = await channel.send({
      embeds: [embed],
      components: [controls],
    });
    if (this.getState() === SessionState.DESTROYED || this.currentTrack !== track) {
      this.disableMessageButtons(sentMessage);
    } else {
      this.setNowPlayingMessage(sentMessage, track);
    }
  }
}
