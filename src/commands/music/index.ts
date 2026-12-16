import { SlashCommandBuilder } from '@discordjs/builders';
import { PermissionFlagsBits } from 'discord-api-types/v10';
import {
  ChannelType,
  ChatInputCommandInteraction,
  GuildMember,
  Message,
} from 'discord.js';
import { trackGenericEvent } from '../../analytics';
import {
  getMusicVolume,
  isJoinableVc,
  setMusicVolume,
} from '../../dbHelpers';
import {
  buildMusicControlRow,
  buildNowPlayingEmbed,
  buildQueueEmbed,
  buildQueuedEmbed,
} from '../../music/embeds';
import { musicManager } from '../../music/musicManager';
import { MusicError } from '../../music/types';
import {
  buildYtdlpTarget,
  MAX_QUERY_LENGTH,
  resolveTrack,
} from '../../music/ytdlp';
import { isShadowBanned, shadowBannedLevel } from '../../shared_assets';
import { MagibotSlashCommand } from '../../types/command';

const slashCommand = new SlashCommandBuilder()
  .setName('music')
  .setDescription('Play and control music in a voice channel.')
  .setDMPermission(false)
  .addSubcommand((subcommand) => subcommand
    .setName('play')
    .setDescription('Play a track from a URL or search query.')
    .addStringOption((option) => option
      .setName('query')
      .setDescription('YouTube/Suno URL or search query.')
      .setMaxLength(MAX_QUERY_LENGTH)
      .setRequired(true)))
  .addSubcommand((subcommand) => subcommand
    .setName('skip')
    .setDescription('Skip the currently playing track.'))
  .addSubcommand((subcommand) => subcommand
    .setName('stop')
    .setDescription('Stop playback, clear the queue, and leave the voice channel.'))
  .addSubcommand((subcommand) => subcommand
    .setName('pause')
    .setDescription('Pause the currently playing track.'))
  .addSubcommand((subcommand) => subcommand
    .setName('resume')
    .setDescription('Resume the paused track.'))
  .addSubcommand((subcommand) => subcommand
    .setName('nowplaying')
    .setDescription('Show the currently playing track.'))
  .addSubcommand((subcommand) => subcommand
    .setName('queue')
    .setDescription('Show the current music queue.'))
  .addSubcommand((subcommand) => subcommand
    .setName('volume')
    .setDescription('View or set the music playback volume (0-100%, default 40%).')
    .addIntegerOption((option) => option
      .setName('percent')
      .setDescription('Volume percentage (0-100). Leave empty to view current volume.')
      .setMinValue(0)
      .setMaxValue(100)
      .setRequired(false)));

async function handlePlay(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild!;
  const member = interaction.member as GuildMember;
  const botMember = guild.members.me!;

  const voiceChannel = member.voice.channel;
  if (!voiceChannel) {
    await interaction.reply({
      content: 'You must join a voice channel before using `/music play`.',
      ephemeral: true,
    });
    return;
  }

  if (voiceChannel.type !== ChannelType.GuildVoice) {
    await interaction.reply({
      content: 'Stage channels are not supported for music playback. Please join a regular voice channel.',
      ephemeral: true,
    });
    return;
  }

  const existingSession = musicManager.getSession(guild.id);
  if (existingSession && existingSession.voiceChannelId !== voiceChannel.id) {
    await interaction.reply({
      content: 'I am already playing music in another voice channel.',
      ephemeral: true,
    });
    return;
  }

  if (!(await isJoinableVc(guild.id, voiceChannel.id))) {
    await interaction.reply({
      content: 'I am not allowed to join this voice channel in this server.',
      ephemeral: true,
    });
    return;
  }

  const perms = voiceChannel.permissionsFor(botMember);
  if (
    !voiceChannel.joinable
    || !perms
    || !perms.has(PermissionFlagsBits.Connect)
    || !perms.has(PermissionFlagsBits.Speak)
  ) {
    await interaction.reply({
      content: 'I need both **Connect** and **Speak** permissions in your voice channel.',
      ephemeral: true,
    });
    return;
  }

  const rawQuery = interaction.options.getString('query', true);

  try {
    // Fast pre-validation before public defer so invalid queries stay ephemeral
    buildYtdlpTarget(rawQuery);
  } catch (err) {
    if (err instanceof MusicError) {
      await interaction.reply({
        content: err.userMessage,
        ephemeral: true,
      });
      return;
    }
    throw err;
  }

  await interaction.deferReply();

  try {
    const track = await resolveTrack(rawQuery, {
      id: member.user.id,
      tag: member.user.tag,
    });

    const currentVoiceChannel = member.voice.channel;
    if (
      !currentVoiceChannel
      || currentVoiceChannel.id !== voiceChannel.id
      || !voiceChannel.members.some((m) => !m.user.bot)
    ) {
      await interaction.followUp(
        'You left the voice channel before the track finished loading.',
      );
      return;
    }

    const latestSession = musicManager.getSession(guild.id);
    if (latestSession && latestSession.voiceChannelId !== voiceChannel.id) {
      await interaction.followUp(
        'I am already playing music in another voice channel.',
      );
      return;
    }

    const musicVolume = await getMusicVolume(guild.id);
    const session = await musicManager.getOrCreateSession(
      guild,
      voiceChannel,
      interaction.channelId,
      musicVolume,
    );

    const { startedImmediately, position } = session.enqueue(track);

    trackGenericEvent({
      userId: member.user.id,
      event: 'music_track_enqueued',
      properties: {
        guildId: guild.id,
        startedImmediately,
      },
    });

    if (startedImmediately) {
      const snapshot = session.getSnapshot();
      const embed = buildNowPlayingEmbed(track, {
        isPaused: snapshot.isPaused,
        queueLength: snapshot.queue.length,
      });
      const controls = buildMusicControlRow(guild.id, {
        isPaused: snapshot.isPaused,
      });
      const replyMessage = (await interaction.followUp({
        embeds: [embed],
        components: [controls],
        fetchReply: true,
      })) as Message;
      session.setNowPlayingMessage(replyMessage, track);
      return;
    }

    const queuedEmbed = buildQueuedEmbed(track, position);
    await interaction.followUp({ embeds: [queuedEmbed] });
  } catch (err) {
    if (err instanceof MusicError) {
      await interaction.followUp(err.userMessage);
      return;
    }
    throw err;
  }
}

async function ensureSameVoiceChannel(
  interaction: ChatInputCommandInteraction,
) {
  const guild = interaction.guild!;
  const member = interaction.member as GuildMember;
  const session = musicManager.getSession(guild.id);

  if (!session) {
    await interaction.reply({
      content: 'Nothing is currently playing.',
      ephemeral: true,
    });
    return null;
  }

  if (
    !member.voice.channelId
    || member.voice.channelId !== session.voiceChannelId
  ) {
    await interaction.reply({
      content: 'You must be in the same voice channel as the bot to control playback.',
      ephemeral: true,
    });
    return null;
  }

  return session;
}

async function runCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const guild = interaction.guild!;
  const member = interaction.member as GuildMember;

  if (
    isShadowBanned(member.id, guild.id, guild.ownerId) !== shadowBannedLevel.not
  ) {
    await interaction.reply({
      content: 'You cant do this.',
      ephemeral: true,
    });
    return;
  }

  const subcommand = interaction.options.getSubcommand(true) as
    | 'play'
    | 'skip'
    | 'stop'
    | 'pause'
    | 'resume'
    | 'nowplaying'
    | 'queue'
    | 'volume';

  if (subcommand === 'play') {
    await handlePlay(interaction);
    return;
  }

  if (subcommand === 'skip') {
    const session = await ensureSameVoiceChannel(interaction);
    if (!session) {
      return;
    }
    const skipped = session.skip();
    if (!skipped) {
      await interaction.reply({
        content: 'Nothing is currently playing to skip.',
        ephemeral: true,
      });
      return;
    }
    await interaction.reply(`Skipped **${skipped.title}**.`);
    return;
  }

  if (subcommand === 'stop') {
    const session = await ensureSameVoiceChannel(interaction);
    if (!session) {
      return;
    }
    session.destroy();
    await interaction.reply('Stopped playback and left the voice channel.');
    return;
  }

  if (subcommand === 'pause') {
    const session = await ensureSameVoiceChannel(interaction);
    if (!session) {
      return;
    }
    const paused = session.pause();
    if (!paused) {
      await interaction.reply({
        content: 'Playback is already paused or not currently playing.',
        ephemeral: true,
      });
      return;
    }
    session.refreshNowPlayingMessage();
    await interaction.reply('Paused playback.');
    return;
  }

  if (subcommand === 'resume') {
    const session = await ensureSameVoiceChannel(interaction);
    if (!session) {
      return;
    }
    const resumed = session.resume();
    if (!resumed) {
      await interaction.reply({
        content: 'Playback is not currently paused.',
        ephemeral: true,
      });
      return;
    }
    session.refreshNowPlayingMessage();
    await interaction.reply('Resumed playback.');
    return;
  }

  if (subcommand === 'nowplaying') {
    const session = musicManager.getSession(guild.id);
    const snapshot = session?.getSnapshot();
    if (!session || !snapshot || !snapshot.currentTrack) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        ephemeral: true,
      });
      return;
    }
    const embed = buildNowPlayingEmbed(snapshot.currentTrack, {
      isPaused: snapshot.isPaused,
      queueLength: snapshot.queue.length,
    });
    const controls = buildMusicControlRow(guild.id, {
      isPaused: snapshot.isPaused,
    });
    const replyMessage = (await interaction.reply({
      embeds: [embed],
      components: [controls],
      fetchReply: true,
    })) as Message;
    session.setNowPlayingMessage(replyMessage, snapshot.currentTrack);
    return;
  }

  if (subcommand === 'queue') {
    const session = musicManager.getSession(guild.id);
    const snapshot = session?.getSnapshot();
    if (
      !snapshot
      || (!snapshot.currentTrack && snapshot.queue.length === 0)
    ) {
      await interaction.reply({
        content: 'The music queue is currently empty.',
        ephemeral: true,
      });
      return;
    }
    const queueEmbed = buildQueueEmbed(snapshot);
    await interaction.reply({ embeds: [queueEmbed] });
    return;
  }

  if (subcommand === 'volume') {
    const percent = interaction.options.getInteger('percent');
    if (percent === null) {
      const activeSession = musicManager.getSession(guild.id);
      const currentVolume = activeSession
        ? activeSession.getVolume()
        : await getMusicVolume(guild.id);
      await interaction.reply(
        `Music volume is currently **${currentVolume}%** (joinsounds/leavesounds are unaffected).`,
      );
      return;
    }

    const savedVolume = await setMusicVolume(guild.id, percent);
    musicManager.getSession(guild.id)?.setVolume(savedVolume);
    await interaction.reply(
      `Music volume set to **${savedVolume}%** (joinsounds/leavesounds are unaffected).`,
    );
  }
}

export const music: MagibotSlashCommand = {
  permissions: [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.EmbedLinks,
  ],
  definition: slashCommand.toJSON(),
  run: runCommand,
};
