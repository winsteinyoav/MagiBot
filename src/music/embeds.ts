import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from 'discord.js';
import { buttonInteractionId } from '../helperFunctions';
import { MusicButtonAction, SessionSnapshot, Track } from './types';

const EMBED_COLOR_PLAYING = 0x5865f2;
const EMBED_COLOR_PAUSED = 0xfee75c;
const EMBED_COLOR_QUEUED = 0x57f287;
const MAX_DESCRIPTION_LENGTH = 4096;
const MAX_QUEUE_PREVIEW_ITEMS = 10;

export function formatDuration(
  durationSec: number | null,
  isLive: boolean,
): string {
  if (isLive) {
    return 'LIVE';
  }
  if (durationSec === null || !Number.isFinite(durationSec) || durationSec < 0) {
    return 'Unknown';
  }
  const totalSeconds = Math.floor(durationSec);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const paddedSec = String(seconds).padStart(2, '0');

  if (hours > 0) {
    const paddedMin = String(minutes).padStart(2, '0');
    return `${hours}:${paddedMin}:${paddedSec}`;
  }
  return `${minutes}:${paddedSec}`;
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function escapeLinkTitle(title: string): string {
  return title.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

export function buildNowPlayingEmbed(
  track: Track,
  options: { isPaused: boolean; queueLength: number },
): EmbedBuilder {
  const statusLabel = options.isPaused ? 'Paused' : 'Now Playing';
  const safeTitle = escapeLinkTitle(truncateText(track.title, 200));

  const embed = new EmbedBuilder()
    .setColor(options.isPaused ? EMBED_COLOR_PAUSED : EMBED_COLOR_PLAYING)
    .setTitle(statusLabel)
    .setDescription(`[${safeTitle}](${track.url})`)
    .addFields(
      {
        name: 'Duration',
        value: formatDuration(track.durationSec, track.isLive),
        inline: true,
      },
      {
        name: 'Requested by',
        value: `<@${track.requestedById}>`,
        inline: true,
      },
      {
        name: 'Up next',
        value: `${options.queueLength} track${options.queueLength === 1 ? '' : 's'}`,
        inline: true,
      },
    );

  if (track.uploader) {
    embed.setAuthor({ name: truncateText(track.uploader, 256) });
  }
  if (track.thumbnailUrl) {
    embed.setThumbnail(track.thumbnailUrl);
  }

  return embed;
}

export function buildQueuedEmbed(track: Track, position: number): EmbedBuilder {
  const safeTitle = escapeLinkTitle(truncateText(track.title, 200));

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR_QUEUED)
    .setTitle('Added to Queue')
    .setDescription(`[${safeTitle}](${track.url})`)
    .addFields(
      {
        name: 'Duration',
        value: formatDuration(track.durationSec, track.isLive),
        inline: true,
      },
      {
        name: 'Position',
        value: `#${position}`,
        inline: true,
      },
      {
        name: 'Requested by',
        value: `<@${track.requestedById}>`,
        inline: true,
      },
    );

  if (track.thumbnailUrl) {
    embed.setThumbnail(track.thumbnailUrl);
  }

  return embed;
}

export function buildQueueEmbed(snapshot: SessionSnapshot): EmbedBuilder {
  const lines: string[] = [];

  if (snapshot.currentTrack) {
    const current = snapshot.currentTrack;
    const status = snapshot.isPaused ? 'Paused' : 'Now Playing';
    const title = escapeLinkTitle(truncateText(current.title, 120));
    const dur = formatDuration(current.durationSec, current.isLive);
    lines.push(`**${status}:** [${title}](${current.url}) \`[${dur}]\``);
  } else {
    lines.push('**Now Playing:** Nothing');
  }

  lines.push('');

  if (snapshot.queue.length === 0) {
    lines.push('*No tracks queued up next.*');
  } else {
    lines.push('**Up Next:**');
    const preview = snapshot.queue.slice(0, MAX_QUEUE_PREVIEW_ITEMS);
    preview.forEach((track, index) => {
      const title = escapeLinkTitle(truncateText(track.title, 100));
      const dur = formatDuration(track.durationSec, track.isLive);
      lines.push(`${index + 1}. [${title}](${track.url}) \`[${dur}]\``);
    });

    const remaining = snapshot.queue.length - preview.length;
    if (remaining > 0) {
      lines.push(`...and ${remaining} more track${remaining === 1 ? '' : 's'}`);
    }
  }

  const description = truncateText(lines.join('\n'), MAX_DESCRIPTION_LENGTH);

  let totalDurationSec = 0;
  let hasUnknownDuration = false;
  const allTracks: Track[] = snapshot.currentTrack
    ? [snapshot.currentTrack, ...snapshot.queue]
    : snapshot.queue;

  allTracks.forEach((track) => {
    if (track.durationSec === null) {
      hasUnknownDuration = true;
    } else {
      totalDurationSec += track.durationSec;
    }
  });

  const totalDurLabel = hasUnknownDuration && totalDurationSec === 0
    ? 'Unknown'
    : `${formatDuration(totalDurationSec, false)}${hasUnknownDuration ? '+' : ''}`;

  const queuedCount = snapshot.queue.length;
  const footerText = `${queuedCount} queued track${queuedCount === 1 ? '' : 's'} | Total duration: ${totalDurLabel}`;

  return new EmbedBuilder()
    .setColor(snapshot.isPaused ? EMBED_COLOR_PAUSED : EMBED_COLOR_PLAYING)
    .setTitle('Music Queue')
    .setDescription(description)
    .setFooter({ text: footerText });
}

function buildCustomId(guildId: string, action: MusicButtonAction): string {
  return `${buttonInteractionId.music}-${guildId}-${action}`;
}

export function buildMusicControlRow(
  guildId: string,
  options: { isPaused: boolean; disabled?: boolean },
): ActionRowBuilder<ButtonBuilder> {
  const isDisabled = Boolean(options.disabled);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildCustomId(guildId, 'togglePause'))
      .setLabel(options.isPaused ? 'Resume' : 'Pause')
      .setStyle(options.isPaused ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(isDisabled),
    new ButtonBuilder()
      .setCustomId(buildCustomId(guildId, 'skip'))
      .setLabel('Skip')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(isDisabled),
    new ButtonBuilder()
      .setCustomId(buildCustomId(guildId, 'stop'))
      .setLabel('Stop')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(isDisabled),
  );
}
