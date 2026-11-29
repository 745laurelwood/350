import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const built = await build({
  stdin: { contents: `export { default as App } from './App'; export * from './tests/appHarness.mjs';
    export { getPlayableCards } from './utils/gameLogic';`, resolveDir: root, loader: 'ts' },
  plugins: [{ name: 'app-boundaries', setup(builder) {
    builder.onLoad({ filter: /\/App\.tsx$/ }, async args => ({ loader: 'tsx', contents: (await readFile(args.path, 'utf8'))
      .replace("import React, { useState, useEffect, useReducer, useRef } from 'react';", "import React, { useState, useEffect, useReducer, useRef } from './tests/appHarness.mjs';")
      .replace("import { flushSync } from 'react-dom';", "import { flushSync } from './tests/appHarness.mjs';")
      .replace("import mqtt from 'mqtt';", "import { mqtt } from './tests/appHarness.mjs';")
      .replace("import { flipTransition } from '@laurelwood/card-class';", "import { flipTransition } from './tests/appHarness.mjs';"),
    }));
  } }],
  bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error',
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', built.outputFiles[0].text)(
  createRequire(import.meta.url), compiled, compiled.exports,
);
const { App, install, cleanup, createHarness, withHarness, broker, until, clock, getPlayableCards } = compiled.exports;

for (const n of [5, 6]) test(`${n} players: actual App joins, plays and restores through encrypted MQTT`, async () => {
  install(App);
  try {
    let host = createHarness('Host');
    await withHarness(host, () => host.props().onCreateRoom(n));
    await until(() => !!host.state().roomId, 'host lobby');
    const roomId = host.state().roomId;
    const invitation = host.props().roomInvite;
    assert(invitation.startsWith(roomId + '.'));
    const players = [host];
    for (let seat = 1; seat < n; seat++) {
      const player = createHarness(`Player ${seat}`);
      withHarness(player, () => player.props().setJoinId(invitation));
      await until(() => player.props().joinId === invitation, 'invitation input');
      await withHarness(player, () => player.props().onJoinRoom());
      await until(() => player.state().players.some(p => p.name === `Player ${seat}`), 'authenticated player join');
      players.push(player);
    }
    await until(() => host.state().players.every(p => p.isHuman), 'all human seats');
    withHarness(host, () => host.props().onStartRound());
    await until(() => players.every(p => p.state().gamePhase === 'BIDDING'), 'bidding snapshots');
    for (let seat = 1; seat < n; seat++) {
      assert(players[seat].state().players[seat].hand.every(c => c.rank > 0));
      assert(players[seat].state().players.filter(p => p.id !== seat).every(p => p.hand.every(c => c.rank === 0)));
      assert.deepEqual(players[seat].state().deck, []);
    }
    withHarness(host, () => host.context().executeBid(350));
    for (let seat = 1; seat < n; seat++) {
      await until(() => players[seat].state().biddingTurn === seat, `bid turn ${seat}`);
      withHarness(players[seat], () => players[seat].context().executePass());
    }
    await until(() => host.state().gamePhase === 'CHOOSING_TRUMP', 'auction completion');
    withHarness(host, () => host.context().executeChooseTrump('S'));
    await until(() => host.state().trumpSuit === 'S', 'trump chosen');
    await clock.advance(250);
    await until(() => players.every(p => p.state().gamePhase === 'CALLING_PARTNERS'), 'full deals');
    const called = host.state().players[1].hand.slice(0, 3);
    withHarness(host, () => host.context().executeCallPartners(called));
    await until(() => players.every(p => p.state().gamePhase === 'PLAYING'), 'partner snapshots');
    assert.deepEqual(host.state().bidderTeamIndices, [0, 1]);
    assert.deepEqual(players[2].state().bidderTeamIndices, [0]);

    const observer = createHarness('Observer');
    withHarness(observer, () => observer.props().setJoinId(invitation));
    await until(() => observer.props().joinId === invitation, 'spectator invitation');
    await withHarness(observer, () => observer.props().onJoinRoom());
    await until(() => observer.state().gamePhase === 'PLAYING', 'spectator joins');
    assert.equal(observer.context().isSpectator, true);
    assert(observer.state().players.every(p => p.hand.every(c => c.rank === 0)));
    assert.deepEqual(observer.state().bidderTeamIndices, [0]);

    // A player reload keeps its key-bound seat and receives only that hand.
    const oldPlayer = players[1];
    const savedPlayer = JSON.parse(oldPlayer.storage.get('three_fifty_session_v2'));
    [...broker.clients].find(client => client.owner === oldPlayer).end();
    const restoredPlayer = createHarness('Player 1', oldPlayer.storage);
    await withHarness(restoredPlayer, () => restoredPlayer.props().onJoinRoom(savedPlayer));
    await until(() => restoredPlayer.state().gamePhase === 'PLAYING', 'restored player');
    assert.equal(restoredPlayer.state().players[1].peerId, host.state().players[1].peerId);
    assert.deepEqual(restoredPlayer.state().players[1].hand, host.state().players[1].hand);
    players[1] = restoredPlayer;

    // Reload the host while clients remain MQTT-connected. A new crypto
    // epoch must be learned through a fresh authenticated handshake.
    const saved = JSON.parse(host.storage.get('three_fifty_session_v2'));
    const oldHost = host;
    const hostClient = [...broker.clients].find(client => client.owner === oldHost);
    hostClient.end();
    host = createHarness('Host', oldHost.storage);
    await withHarness(host, () => host.props().onCreateRoom(n, saved));
    await until(() => host.state().gamePhase === 'PLAYING', 'restored host');
    players[0] = host;
    assert.equal(host.props().roomInvite ?? host.context().roomInvite, invitation);
    const beforeWake = players.map(p => p.state());
    if (n === 5) {
      for (const player of [...players.slice(1), observer]) withHarness(player, () => player.wake());
    } else {
      // No page reload or visibility event: missing heartbeat ACKs trigger
      // a fresh HELLO and restore connected clients automatically.
      await clock.advance(31_000);
    }
    await until(() => players.slice(1).every((p, index) => p.state() !== beforeWake[index + 1]
      && p.state().roomId === roomId && !p.props().joinError), 'client wake reauthentication');
    // A verified request after restore proves the new epoch was established.
    for (let trick = 0; trick < (n === 5 ? 10 : 8) && host.state().gamePhase === 'PLAYING'; trick++) {
      for (let move = 0; move < n; move++) {
        const seat = host.state().currentTurn;
        const player = players[seat];
        await until(() => player.state().currentTurn === seat && player.state().currentTrick.length === move, 'play turn synchronization');
        const chosen = getPlayableCards(player.state().players[seat].hand, player.state().ledSuit)[0];
        assert(chosen?.rank > 0);
        withHarness(player, () => player.context().executePlayCard(chosen.id));
        await until(() => host.state().currentTrick.length === move + 1, `accepted play ${trick}:${move}`);
      }
      await until(() => players.every(p => p.state().currentTrick.length === n), 'public trick synchronization');
      await clock.advance(1700);
      await until(() => host.state().completedTricks.length === trick + 1, 'trick completion');
    }
    try {
      await until(() => players.every(p => p.state().gamePhase === 'GAME_OVER'), 'final scoring snapshots');
    } catch (error) {
      console.error(players.map(p => ({ phase: p.state().gamePhase, tricks: p.state().completedTricks.length,
        cards: p.state().currentTrick.length, last: p.state().gameLog.slice(-3) })));
      throw error;
    }
    for (const player of players.slice(1)) assert.deepEqual(player.state().roundScores, host.state().roundScores);
    await until(() => observer.state().gamePhase === 'GAME_OVER', 'spectator result');
    assert.deepEqual(observer.state().roundScores, host.state().roundScores);
    assert(broker.packets.length > 0);
    assert(broker.packets.every(({ payload }) => payload.type === 'SECURE_MESSAGE'));
    assert(broker.packets.every(({ topic }) => topic === `three_fifty_game_${roomId}`));
  } finally { cleanup(); }
});
