import { DiscordGatewayAdapterCreator } from '@discordjs/voice';
import { Guild, VoiceBasedChannel, VoiceState } from 'discord.js';
import { GuildMusicSession } from './guildMusicSession';
import { SessionState } from './types';

export type BeforeJoinHook = (guildId: string) => void;

class MusicManager {
  private readonly sessions = new Map<string, GuildMusicSession>();

  private readonly beforeJoinHooks: BeforeJoinHook[] = [];

  public registerBeforeJoinHook(hook: BeforeJoinHook): void {
    this.beforeJoinHooks.push(hook);
  }

  public hasActiveSession(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    return Boolean(session && session.getState() !== SessionState.DESTROYED);
  }

  public getSession(guildId: string): GuildMusicSession | undefined {
    const session = this.sessions.get(guildId);
    if (session && session.getState() === SessionState.DESTROYED) {
      this.sessions.delete(guildId);
      return undefined;
    }
    return session;
  }

  public async getOrCreateSession(
    guild: Guild,
    voiceChannel: VoiceBasedChannel,
    textChannelId: string,
    initialVolume?: number,
  ): Promise<GuildMusicSession> {
    const existing = this.getSession(guild.id);
    if (existing) {
      existing.setTextChannelId(textChannelId);
      await existing.waitUntilReady();
      return existing;
    }

    this.beforeJoinHooks.forEach((hook) => {
      try {
        hook(guild.id);
      } catch {
        // Ignore hook failures so music playback can proceed
      }
    });

    const session = new GuildMusicSession({
      guildId: guild.id,
      voiceChannelId: voiceChannel.id,
      textChannelId,
      initialVolume,
      adapterCreator: guild.voiceAdapterCreator as DiscordGatewayAdapterCreator,
      client: guild.client,
      onDestroyed: (destroyedGuildId) => {
        if (this.sessions.get(destroyedGuildId) === session) {
          this.sessions.delete(destroyedGuildId);
        }
      },
    });

    // Register immediately BEFORE awaiting voice readiness to guard concurrent joinsounds/plays
    this.sessions.set(guild.id, session);

    try {
      await session.waitUntilReady();
    } catch (err) {
      if (this.sessions.get(guild.id) === session) {
        this.sessions.delete(guild.id);
      }
      throw err;
    }

    return session;
  }

  public handleVoiceStateUpdate(
    oldState: VoiceState,
    newState: VoiceState,
  ): void {
    const guildId = newState.guild.id;
    const session = this.getSession(guildId);
    if (!session) {
      return;
    }

    const botUserId = newState.guild.members.me?.user.id;
    if (botUserId && newState.id === botUserId) {
      if (!newState.channelId) {
        session.destroy();
        return;
      }
      if (newState.channelId !== session.voiceChannelId) {
        session.setVoiceChannelId(newState.channelId);
        const movedChannel = newState.channel;
        if (movedChannel && !movedChannel.members.some((m) => !m.user.bot)) {
          session.destroy('Left the voice channel because everyone left.');
        }
      }
      return;
    }

    if (
      oldState.channelId === session.voiceChannelId
      && newState.channelId !== session.voiceChannelId
      && oldState.channel
    ) {
      const hasListeners = oldState.channel.members.some(
        (member) => !member.user.bot,
      );
      if (!hasListeners) {
        session.destroy('Left the voice channel because everyone left.');
      }
    }
  }

  public handleGuildDelete(guildId: string): void {
    const session = this.getSession(guildId);
    if (session) {
      session.destroy();
    }
  }

  public destroyAllSessions(): void {
    const activeSessions = Array.from(this.sessions.values());
    activeSessions.forEach((session) => {
      session.destroy();
    });
    this.sessions.clear();
  }
}

export const musicManager = new MusicManager();
