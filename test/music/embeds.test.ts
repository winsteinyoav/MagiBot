import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ButtonStyle } from 'discord.js';
import { buttonInteractionId } from '../../src/helperFunctions';
import {
  buildMusicControlRow,
  buildNowPlayingEmbed,
  buildQueuedEmbed,
  buildQueueEmbed,
  formatDuration,
} from '../../src/music/embeds';
import { SessionSnapshot, SessionState, Track } from '../../src/music/types';

function makeTrack(index: number, overrides: Partial<Track> = {}): Track {
  return {
    id: `id-${index}`,
    title: `Track Title ${index}`,
    url: `https://www.youtube.com/watch?v=track${index}`,
    durationSec: 180,
    isLive: false,
    uploader: `Uploader ${index}`,
    thumbnailUrl: `https://i.ytimg.com/vi/track${index}/hqdefault.jpg`,
    requestedById: '111222333',
    requestedByTag: 'user#0001',
    ...overrides,
  };
}

describe('formatDuration', () => {
  it('formats live, unknown, under-hour, and multi-hour durations', () => {
    assert.equal(formatDuration(100, true), 'LIVE');
    assert.equal(formatDuration(null, false), 'Unknown');
    assert.equal(formatDuration(Number.NaN, false), 'Unknown');
    assert.equal(formatDuration(-10, false), 'Unknown');
    assert.equal(formatDuration(0, false), '0:00');
    assert.equal(formatDuration(5, false), '0:05');
    assert.equal(formatDuration(65, false), '1:05');
    assert.equal(formatDuration(3599, false), '59:59');
    assert.equal(formatDuration(3600, false), '1:00:00');
    assert.equal(formatDuration(3661, false), '1:01:01');
    assert.equal(formatDuration(10800, false), '3:00:00');
  });
});

describe('buildNowPlayingEmbed', () => {
  it('renders playing and paused embeds with escaped title, author, thumbnail, and fields', () => {
    const track = makeTrack(1, {
      title: '[Official] Song [HD]',
      durationSec: 245,
      uploader: 'Artist Name',
    });

    const playing = buildNowPlayingEmbed(track, { isPaused: false, queueLength: 1 }).toJSON();
    assert.equal(playing.title, 'Now Playing');
    assert.equal(
      playing.description,
      `[\\[Official\\] Song \\[HD\\]](${track.url})`,
    );
    assert.equal(playing.author?.name, 'Artist Name');
    assert.equal(playing.thumbnail?.url, track.thumbnailUrl);
    assert.equal(playing.fields?.[0].value, '4:05');
    assert.equal(playing.fields?.[1].value, `<@${track.requestedById}>`);
    assert.equal(playing.fields?.[2].value, '1 track');

    const paused = buildNowPlayingEmbed(
      makeTrack(2, { uploader: null, thumbnailUrl: null }),
      { isPaused: true, queueLength: 3 },
    ).toJSON();
    assert.equal(paused.title, 'Paused');
    assert.equal(paused.author, undefined);
    assert.equal(paused.thumbnail, undefined);
    assert.equal(paused.fields?.[2].value, '3 tracks');
  });

  it('truncates excessively long titles and uploader names safely', () => {
    const track = makeTrack(1, {
      title: 'X'.repeat(500),
      uploader: 'Y'.repeat(500),
    });
    const json = buildNowPlayingEmbed(track, { isPaused: false, queueLength: 0 }).toJSON();
    assert.ok((json.author?.name.length ?? 0) <= 256);
    assert.ok((json.description?.length ?? 0) <= 4096);
    assert.ok(json.description?.includes('...'));
  });
});

describe('buildQueuedEmbed', () => {
  it('includes position, duration, requester, and thumbnail', () => {
    const track = makeTrack(7, { durationSec: 125 });
    const json = buildQueuedEmbed(track, 4).toJSON();
    assert.equal(json.title, 'Added to Queue');
    assert.equal(json.fields?.[0].value, '2:05');
    assert.equal(json.fields?.[1].value, '#4');
    assert.equal(json.fields?.[2].value, `<@${track.requestedById}>`);
    assert.equal(json.thumbnail?.url, track.thumbnailUrl);
  });
});

describe('buildQueueEmbed', () => {
  it('stays well under 4096 chars with 50 long tracks and summarizes remaining items', () => {
    const current = makeTrack(0, {
      title: 'A'.repeat(300),
      url: `https://www.youtube.com/watch?v=${'c'.repeat(80)}`,
      durationSec: 200,
    });
    const queue = Array.from({ length: 50 }, (_, i) => makeTrack(i + 1, {
      title: `Long Track ${i + 1} ${'Z'.repeat(300)}`,
      url: `https://www.youtube.com/watch?v=${String(i).padStart(80, '0')}`,
      durationSec: i === 49 ? null : 120,
    }));

    const snapshot: SessionSnapshot = {
      guildId: 'guild-1',
      voiceChannelId: 'vc-1',
      textChannelId: 'tc-1',
      state: SessionState.PLAYING,
      currentTrack: current,
      queue,
      isPaused: false,
    };

    const json = buildQueueEmbed(snapshot).toJSON();
    assert.equal(json.title, 'Music Queue');
    assert.ok(json.description);
    assert.ok(
      json.description.length < 4096,
      `Expected description < 4096 chars, got ${json.description.length}`,
    );
    assert.ok(json.description.includes('...and 40 more tracks'));
    assert.ok(json.footer?.text.includes('50 queued tracks'));
    assert.ok(json.footer?.text.endsWith('+'));
  });

  it('handles empty queue with no current track', () => {
    const snapshot: SessionSnapshot = {
      guildId: 'guild-1',
      voiceChannelId: 'vc-1',
      textChannelId: 'tc-1',
      state: SessionState.IDLE,
      currentTrack: null,
      queue: [],
      isPaused: false,
    };
    const json = buildQueueEmbed(snapshot).toJSON();
    assert.ok(json.description?.includes('Nothing'));
    assert.ok(json.description?.includes('No tracks queued up next'));
    assert.ok(json.footer?.text.includes('0 queued tracks'));
  });
});

describe('buildMusicControlRow', () => {
  it('builds pause/skip/stop buttons with expected customIds and states', () => {
    const guildId = '987654321098765432';
    const playingRow = buildMusicControlRow(guildId, { isPaused: false }).toJSON();
    assert.equal(playingRow.components.length, 3);

    const [pauseBtn, skipBtn, stopBtn] = playingRow.components as Array<{
      custom_id?: string;
      label?: string;
      style?: ButtonStyle;
      disabled?: boolean;
    }>;

    assert.equal(pauseBtn.custom_id, `${buttonInteractionId.music}-${guildId}-togglePause`);
    assert.equal(pauseBtn.label, 'Pause');
    assert.equal(pauseBtn.style, ButtonStyle.Secondary);
    assert.equal(pauseBtn.disabled, false);

    assert.equal(skipBtn.custom_id, `${buttonInteractionId.music}-${guildId}-skip`);
    assert.equal(skipBtn.label, 'Skip');
    assert.equal(skipBtn.style, ButtonStyle.Primary);

    assert.equal(stopBtn.custom_id, `${buttonInteractionId.music}-${guildId}-stop`);
    assert.equal(stopBtn.label, 'Stop');
    assert.equal(stopBtn.style, ButtonStyle.Danger);

    const pausedDisabledRow = buildMusicControlRow(guildId, {
      isPaused: true,
      disabled: true,
    }).toJSON();
    const [resumeBtn, skipDisabled, stopDisabled] = pausedDisabledRow.components as Array<{
      label?: string;
      style?: ButtonStyle;
      disabled?: boolean;
    }>;
    assert.equal(resumeBtn.label, 'Resume');
    assert.equal(resumeBtn.style, ButtonStyle.Success);
    assert.equal(resumeBtn.disabled, true);
    assert.equal(skipDisabled.disabled, true);
    assert.equal(stopDisabled.disabled, true);
  });
});
