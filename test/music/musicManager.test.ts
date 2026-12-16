import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getVoiceConnection,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import {
  Collection,
  Guild,
  GuildMember,
  VoiceBasedChannel,
  VoiceState,
} from 'discord.js';
import { musicManager } from '../../src/music/musicManager';

const BOT_ID = 'bot-user-id';

function createMockGuild(guildId: string): Guild {
  return {
    id: guildId,
    voiceAdapterCreator: () => ({
      sendPayload: () => true,
      destroy: () => {},
    }),
    members: {
      me: { user: { id: BOT_ID } },
    },
  } as unknown as Guild;
}

function createMockVoiceChannel(
  channelId: string,
  members: Array<{ id: string; bot: boolean }>,
): VoiceBasedChannel {
  const col = new Collection<string, GuildMember>();
  members.forEach((m) => {
    col.set(m.id, { user: { id: m.id, bot: m.bot } } as unknown as GuildMember);
  });
  return {
    id: channelId,
    members: col,
  } as unknown as VoiceBasedChannel;
}

function createMockVoiceState(
  guildId: string,
  userId: string,
  channel: VoiceBasedChannel | null,
): VoiceState {
  return {
    id: userId,
    channelId: channel ? channel.id : null,
    channel,
    guild: {
      id: guildId,
      members: {
        me: { user: { id: BOT_ID } },
      },
    },
  } as unknown as VoiceState;
}

function markConnectionReady(guildId: string): void {
  const conn = getVoiceConnection(guildId);
  assert.ok(conn, 'Expected voice connection to be created synchronously');
  const internalConn = conn as unknown as {
    _state: Record<string, unknown>;
  };
  internalConn._state = {
    ...internalConn._state,
    status: VoiceConnectionStatus.Ready,
    networking: {
      setSpeaking: () => {},
      destroy: () => {},
      off: () => {},
      state: { code: 4 },
    },
  };
  conn.emit(VoiceConnectionStatus.Ready, conn.state, conn.state);
}

async function createReadySession(guildId: string, voiceChannelId: string) {
  const guild = createMockGuild(guildId);
  const vc = createMockVoiceChannel(voiceChannelId, [
    { id: BOT_ID, bot: true },
    { id: 'user-1', bot: false },
  ]);

  const pending = musicManager.getOrCreateSession(guild, vc, 'text-1');
  markConnectionReady(guildId);

  return pending;
}

describe('musicManager', () => {
  afterEach(() => {
    musicManager.destroyAllSessions();
  });

  it('reports hasActiveSession=true during connect handshake and invokes beforeJoinHook', async () => {
    const guildId = 'guild-handshake';
    const hookCalls: string[] = [];

    musicManager.registerBeforeJoinHook((gid) => {
      if (gid === guildId) {
        hookCalls.push(gid);
      }
    });

    const guild = createMockGuild(guildId);
    const vc = createMockVoiceChannel('vc-1', [{ id: 'user-1', bot: false }]);

    assert.equal(musicManager.hasActiveSession(guildId), false);

    // Start connect handshake (connection is still in Signalling, not Ready yet)
    const pending = musicManager.getOrCreateSession(guild, vc, 'tc-1');

    assert.deepEqual(hookCalls, [guildId]);
    assert.equal(musicManager.hasActiveSession(guildId), true);

    markConnectionReady(guildId);

    const session = await pending;
    assert.equal(session.guildId, guildId);
    assert.equal(musicManager.hasActiveSession(guildId), true);

    // Reusing existing session does NOT re-invoke beforeJoinHook
    const sameSession = await musicManager.getOrCreateSession(guild, vc, 'tc-2');
    assert.equal(sameSession, session);
    assert.equal(session.textChannelId, 'tc-2');
    assert.deepEqual(hookCalls, [guildId]);
  });

  it('handleVoiceStateUpdate destroys session when last non-bot leaves', async () => {
    const guildId = 'guild-empty';
    await createReadySession(guildId, 'vc-1');

    const emptyOldVc = createMockVoiceChannel('vc-1', [
      { id: BOT_ID, bot: true },
    ]);
    const oldState = createMockVoiceState(guildId, 'user-1', emptyOldVc);
    const newState = createMockVoiceState(guildId, 'user-1', null);

    musicManager.handleVoiceStateUpdate(oldState, newState);
    assert.equal(musicManager.hasActiveSession(guildId), false);
  });

  it('handleVoiceStateUpdate keeps session alive when >=1 non-bot remains', async () => {
    const guildId = 'guild-remains';
    await createReadySession(guildId, 'vc-1');

    const stillOccupiedVc = createMockVoiceChannel('vc-1', [
      { id: BOT_ID, bot: true },
      { id: 'user-2', bot: false },
    ]);
    const oldState = createMockVoiceState(guildId, 'user-1', stillOccupiedVc);
    const newState = createMockVoiceState(guildId, 'user-1', null);

    musicManager.handleVoiceStateUpdate(oldState, newState);
    assert.equal(musicManager.hasActiveSession(guildId), true);
  });

  it('handleVoiceStateUpdate updates channel when bot is moved to occupied VC and destroys if moved to empty VC', async () => {
    const guildId = 'guild-move';
    const session = await createReadySession(guildId, 'vc-1');

    const vc1 = createMockVoiceChannel('vc-1', [{ id: 'user-1', bot: false }]);
    const vc2Occupied = createMockVoiceChannel('vc-2', [
      { id: BOT_ID, bot: true },
      { id: 'user-3', bot: false },
    ]);
    musicManager.handleVoiceStateUpdate(
      createMockVoiceState(guildId, BOT_ID, vc1),
      createMockVoiceState(guildId, BOT_ID, vc2Occupied),
    );
    assert.equal(musicManager.hasActiveSession(guildId), true);
    assert.equal(session.voiceChannelId, 'vc-2');

    // Now move bot to an empty VC
    const vc3Empty = createMockVoiceChannel('vc-3', [
      { id: BOT_ID, bot: true },
    ]);
    musicManager.handleVoiceStateUpdate(
      createMockVoiceState(guildId, BOT_ID, vc2Occupied),
      createMockVoiceState(guildId, BOT_ID, vc3Empty),
    );
    assert.equal(musicManager.hasActiveSession(guildId), false);
  });

  it('handleVoiceStateUpdate destroys session when bot is kicked from VC', async () => {
    const guildId = 'guild-kick';
    await createReadySession(guildId, 'vc-1');

    const vc1 = createMockVoiceChannel('vc-1', [{ id: 'user-1', bot: false }]);
    musicManager.handleVoiceStateUpdate(
      createMockVoiceState(guildId, BOT_ID, vc1),
      createMockVoiceState(guildId, BOT_ID, null),
    );
    assert.equal(musicManager.hasActiveSession(guildId), false);
  });

  it('handleGuildDelete destroys only the target guild session', async () => {
    await createReadySession('guild-a', 'vc-a');
    await createReadySession('guild-b', 'vc-b');

    musicManager.handleGuildDelete('guild-a');
    assert.equal(musicManager.hasActiveSession('guild-a'), false);
    assert.equal(musicManager.hasActiveSession('guild-b'), true);
  });

  it('destroyAllSessions destroys all active sessions across guilds', async () => {
    await createReadySession('guild-1', 'vc-1');
    await createReadySession('guild-2', 'vc-2');

    musicManager.destroyAllSessions();
    assert.equal(musicManager.hasActiveSession('guild-1'), false);
    assert.equal(musicManager.hasActiveSession('guild-2'), false);
  });
});
