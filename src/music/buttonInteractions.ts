import { ButtonInteraction, GuildMember } from 'discord.js';
import { buttonInteractionId } from '../helperFunctions';
import { isShadowBanned, shadowBannedLevel } from '../shared_assets';
import { buildMusicControlRow, buildNowPlayingEmbed } from './embeds';
import { musicManager } from './musicManager';
import { MusicButtonAction } from './types';

function isMusicButtonInteraction(interaction: ButtonInteraction): boolean {
  return interaction.customId.startsWith(
    `${buttonInteractionId.music}-${interaction.guildId}-`,
  );
}

export async function onMusicButtonInteraction(
  interaction: ButtonInteraction,
): Promise<boolean> {
  if (!interaction.guildId || !isMusicButtonInteraction(interaction)) {
    return false;
  }

  if (
    interaction.guild
    && isShadowBanned(
      interaction.user.id,
      interaction.guildId,
      interaction.guild.ownerId,
    ) !== shadowBannedLevel.not
  ) {
    await interaction.reply({
      content: 'You cant do this.',
      ephemeral: true,
    });
    return true;
  }

  const parts = interaction.customId.split('-');
  const action = parts[2] as MusicButtonAction | undefined;
  const session = musicManager.getSession(interaction.guildId);

  if (!session) {
    await interaction.reply({
      content: 'There is no active music session.',
      ephemeral: true,
    });
    return true;
  }

  const member = interaction.member as GuildMember | null;
  const memberChannelId = member?.voice?.channelId ?? null;
  if (!memberChannelId || memberChannelId !== session.voiceChannelId) {
    await interaction.reply({
      content: 'You must be in the same voice channel as the bot to control playback.',
      ephemeral: true,
    });
    return true;
  }

  if (action === 'togglePause') {
    const snapshotBefore = session.getSnapshot();
    if (!snapshotBefore.currentTrack) {
      await interaction.reply({
        content: 'Nothing is currently playing.',
        ephemeral: true,
      });
      return true;
    }

    const isPaused = session.togglePause();
    const snapshotAfter = session.getSnapshot();
    const track = snapshotAfter.currentTrack ?? snapshotBefore.currentTrack;

    const updatedEmbed = buildNowPlayingEmbed(track, {
      isPaused,
      queueLength: snapshotAfter.queue.length,
    });
    const updatedControls = buildMusicControlRow(interaction.guildId, {
      isPaused,
    });

    await interaction.update({
      embeds: [updatedEmbed],
      components: [updatedControls],
    });
    return true;
  }

  if (action === 'skip') {
    session.detachNowPlayingMessage(interaction.message.id);
    const skipped = session.skip();
    if (!skipped) {
      await interaction.reply({
        content: 'Nothing is currently playing to skip.',
        ephemeral: true,
      });
      return true;
    }

    const disabledControls = buildMusicControlRow(interaction.guildId, {
      isPaused: false,
      disabled: true,
    });
    await interaction.update({ components: [disabledControls] });
    await interaction.followUp({
      content: `Skipped **${skipped.title}**.`,
    });
    return true;
  }

  if (action === 'stop') {
    session.detachNowPlayingMessage(interaction.message.id);
    const disabledControls = buildMusicControlRow(interaction.guildId, {
      isPaused: false,
      disabled: true,
    });
    try {
      await interaction.update({ components: [disabledControls] });
    } finally {
      session.destroy();
    }
    await interaction.followUp({
      content: 'Stopped playback and left the voice channel.',
    });
    return true;
  }

  await interaction.reply({
    content: 'Unknown music control action.',
    ephemeral: true,
  });
  return true;
}
