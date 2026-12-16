import { ChildProcess } from 'node:child_process';
import { AudioResource } from '@discordjs/voice';

export interface TrackRequester {
  id: string;
  tag: string;
}

export type TrackSource = 'ytdlp' | 'suno';

export interface Track {
  id: string;
  title: string;
  url: string;
  durationSec: number | null;
  isLive: boolean;
  uploader: string | null;
  thumbnailUrl: string | null;
  requestedById: string;
  requestedByTag: string;
  source?: TrackSource;
  sunoMediaUrl?: string;
}

// eslint-disable-next-line no-shadow
export enum SessionState {
  IDLE = 'IDLE',
  LOADING = 'LOADING',
  PLAYING = 'PLAYING',
  PAUSED = 'PAUSED',
  DESTROYED = 'DESTROYED',
}

// eslint-disable-next-line no-shadow
export enum MusicErrorCode {
  INVALID_QUERY = 'INVALID_QUERY',
  UNSUPPORTED_URL = 'UNSUPPORTED_URL',
  NOT_FOUND = 'NOT_FOUND',
  LIVE_NOT_ALLOWED = 'LIVE_NOT_ALLOWED',
  DURATION_EXCEEDED = 'DURATION_EXCEEDED',
  UNAVAILABLE = 'UNAVAILABLE',
  GEO_BLOCKED = 'GEO_BLOCKED',
  AGE_RESTRICTED = 'AGE_RESTRICTED',
  RATE_LIMITED = 'RATE_LIMITED',
  TIMEOUT = 'TIMEOUT',
  YTDLP_ERROR = 'YTDLP_ERROR',
  PIPELINE_ERROR = 'PIPELINE_ERROR',
  QUEUE_FULL = 'QUEUE_FULL',
  VOICE_CONNECTION_FAILED = 'VOICE_CONNECTION_FAILED',
}

export class MusicError extends Error {
  public readonly code: MusicErrorCode;

  public readonly userMessage: string;

  constructor(
    code: MusicErrorCode,
    userMessage: string,
    technicalMessage?: string,
  ) {
    super(technicalMessage ?? userMessage);
    this.name = 'MusicError';
    this.code = code;
    this.userMessage = userMessage;
    Object.setPrototypeOf(this, MusicError.prototype);
  }
}

export interface AudioStreamPipeline {
  resource: AudioResource<Track>;
  ytdlpProcess?: ChildProcess;
  ffmpegProcess: ChildProcess;
  destroy: () => void;
}

export interface SessionSnapshot {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  state: SessionState;
  currentTrack: Track | null;
  queue: Track[];
  isPaused: boolean;
}

export type MusicButtonAction = 'togglePause' | 'skip' | 'stop';
