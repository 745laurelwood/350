import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

// Exercise the same TypeScript modules the browser uses, without a DOM or
// copies of the rules. esbuild is supplied by the existing Vite dependency.
const bundled = await build({
  stdin: {
    contents: `
      export * from './gameReducer';
      export * from './rules';
      export * from './utils/deck';
      export * from './utils/gameLogic';
      export * from './utils/ai';
      export * from './utils/network';
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { BiddingControls } from './components/panels';
      import { nextBidAmount } from './rules';
      export const renderBidControls = currentBid => renderToStaticMarkup(
        React.createElement(BiddingControls, {
          minBidAmount: nextBidAmount(currentBid), onBid() {}, onPass() {},
        }),
      );
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  logLevel: 'error',
});
const bundledModule = { exports: {} };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(
  createRequire(import.meta.url), bundledModule, bundledModule.exports,
);
const app = bundledModule.exports;
const {
  gameReducer: reduce, INITIAL_STATE, createDeck, getCallableCards, cardPoints,
  handSizeInitial, handSizeFull, numTricks, partnerCardsForBid, nextBidAmount,
  getPlayableCards, getTrickWinner, partnersRevealed, knownTeamFor, knownTeamsForPlayer,
  bidderCannotMakeBid, aiChooseBid, aiChooseTrump, aiChooseCallCards, aiChooseCard,
  isAuthorizedClientAction, stateForSeat, applyPublicPlay, renderBidControls,
} = app;

const card = id => ({ id, suit: id.split('-')[0], rank: Number(id.split('-')[1]) });
const ids = cards => cards.map(c => c.id);
const dispatch = (state, type, payload) => reduce(state, { type, ...(payload === undefined ? {} : { payload }) });
const lobby = n => dispatch(INITIAL_STATE, 'START_GAME', { playerName: 'Human', numPlayers: n });
const start = n => dispatch(lobby(n), 'START_ROUND');
const bid = (state, amount) => dispatch(state, 'PLACE_BID', { playerIndex: state.biddingTurn, amount });
const pass = state => dispatch(state, 'PASS_BID', { playerIndex: state.biddingTurn });
const call = (state, cardIds) => dispatch(state, 'CALL_PARTNERS', { cardIds });

function contract(n, value = 220) {
  let state = bid(start(n), value);
  while (state.gamePhase === 'BIDDING') state = pass(state);
  return state;
}

function dealt(n, value = 220) {
  return dispatch(dispatch(contract(n, value), 'CHOOSE_TRUMP', { suit: 'S' }), 'DEAL_REMAINING');
}

function playing(n, value = 220) {
  const state = dealt(n, value);
  const calls = aiChooseCallCards(state.players[state.bidWinner].hand, n, value, state.trumpSuit);
  return call(state, ids(calls));
}

function randomStream(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function withRandom(random, run) {
  const previous = Math.random;
  Math.random = random;
  try { return run(); } finally { Math.random = previous; }
}

for (const n of [5, 6]) {
  test(`${n} players: deck, initial/full deal and total points`, () => {
    const deck = createDeck(n);
    assert.equal(deck.length, n * handSizeFull(n));
    assert.equal(new Set(ids(deck)).size, deck.length);
    assert.equal(cardPoints(deck), 350);
    assert(!ids(deck).includes('H-2'));
    assert(!ids(deck).includes('D-2'));
    assert.equal(ids(deck).includes('S-2'), n === 5);
    assert.equal(ids(deck).includes('C-2'), n === 5);
    const initial = start(n);
    assert(initial.players.every(p => p.hand.length === handSizeInitial(n)));
    assert.equal(initial.deck.length, deck.length - n * handSizeInitial(n));
    const full = dealt(n);
    assert(full.players.every(p => p.hand.length === handSizeFull(n)));
    assert.equal(full.deck.length, 0);
    assert.deepEqual(new Set(full.players.flatMap(p => ids(p.hand))), new Set(ids(deck)));
  });

  test(`${n} players: all-pass rotates dealer, deals clockwise and permits a fresh auction`, () => {
    withRandom(() => 0.999999, () => {
      let state = start(n);
      assert.equal(state.dealerIndex, n - 1);
      assert.equal(state.biddingTurn, 0);
      assert.strictEqual(dispatch(state, 'START_ROUND'), state);
      for (let i = 0; i < n; i++) state = pass(state);
      assert.equal(state.currentBid, null);
      assert.equal(state.passedPlayers.length, n);
      const before = structuredClone(state);
      const redealt = dispatch(state, 'START_ROUND');
      assert.deepEqual(state, before);
      assert.equal(redealt.dealerIndex, 0);
      assert.equal(redealt.biddingTurn, 1);
      assert.deepEqual(redealt.passedPlayers, []);
      const deck = createDeck(n);
      const k = handSizeInitial(n);
      for (let offset = 0; offset < n; offset++) {
        assert.deepEqual(ids(redealt.players[(1 + offset) % n].hand), ids(deck.slice(offset * k, (offset + 1) * k)));
      }
      let state2 = bid(redealt, 220);
      while (state2.gamePhase === 'BIDDING') state2 = pass(state2);
      state2 = dispatch(dispatch(state2, 'CHOOSE_TRUMP', { suit: 'S' }), 'DEAL_REMAINING');
      const extra = handSizeFull(n) - k;
      for (let offset = 0; offset < n; offset++) {
        const first = n * k + offset * extra;
        assert.deepEqual(ids(state2.players[(1 + offset) % n].hand.slice(k)), ids(deck.slice(first, first + extra)));
      }
    });
  });

  test(`${n} players: passes stay permanent, last unbid player may open or redeal`, () => {
    let state = start(n);
    for (let i = 0; i < n - 1; i++) state = pass(state);
    assert.equal(state.gamePhase, 'BIDDING');
    const opening = bid(state, 220);
    assert.equal(opening.gamePhase, 'CHOOSING_TRUMP');
    assert.equal(opening.bidWinner, n - 1);
    assert.strictEqual(dispatch(opening, 'PLACE_BID', { playerIndex: 0, amount: 225 }), opening);
    const allPassed = pass(state);
    assert.equal(allPassed.passedPlayers.length, n);
    assert.equal(allPassed.currentBid, null);
  });

  test(`${n} players: a strong computer hand passes over 350 and auction completes`, () => {
    const strong = ['S-3', 'S-14', 'S-13', 'S-12', 'H-14'].slice(0, handSizeInitial(n)).map(card);
    for (const random of [() => 0, () => 0.99]) {
      assert.equal(withRandom(random, () => aiChooseBid(strong, 350)), 'PASS');
    }
    let state = bid(start(n), 350);
    for (let i = 1; i < n; i++) {
      const decision = aiChooseBid(strong, state.currentBid);
      assert.equal(decision, 'PASS');
      state = pass(state);
    }
    assert.equal(state.gamePhase, 'CHOOSING_TRUMP');
    assert.equal(state.bidWinner, 0);
    assert.equal(state.bidValue, 350);
  });

  test(`${n} players: called cards are distinct, valid and may have the same holder`, () => {
    for (const [value, required] of [[220, 1], [270, 1], [275, 2], [330, 2], [335, 3], [350, 3]]) {
      assert.equal(partnerCardsForBid(value), required);
      const state = dealt(n, value);
      const partner = state.players[1];
      const selected = ids(partner.hand.slice(0, required));
      const called = call(state, selected);
      assert.equal(called.gamePhase, 'PLAYING');
      assert.equal(called.currentTurn, state.bidWinner);
      assert.equal(called.trickLeader, state.bidWinner);
      assert.deepEqual(called.bidderTeamIndices, [0, 1]);
      assert.deepEqual(ids(called.partnerCards), selected);
      assert.strictEqual(call(state, []), state);
      assert.strictEqual(call(state, ids(state.players[0].hand.slice(0, required))), state);
      assert.strictEqual(call(state, ['not-a-card', ...selected.slice(1)]), state);
      if (required > 1) assert.strictEqual(call(state, Array(required).fill(selected[0])), state);
    }
  });

  test(`${n} players: turn order, follow suit, trump capture and winner lead`, () => {
    let state = playing(n);
    const hands = [
      ['H-14', 'C-4'], ['H-13', 'S-3'], ['H-12', 'S-14'],
      ['C-14', 'S-4'], ['H-11', 'C-6'], ['H-10', 'S-5'],
    ];
    state = { ...state, players: state.players.map((p, i) => ({ ...p, hand: hands[i].map(card) })) };
    const play = (index, id) => dispatch(state, 'PLAY_CARD', { playerIndex: index, cardId: id });
    assert.strictEqual(play(1, 'H-13'), state);
    assert.strictEqual(play(0, 'missing'), state);
    const original = structuredClone(state);
    state = play(0, 'H-14');
    assert.equal(state.currentTurn, 1);
    assert.equal(state.ledSuit, 'H');
    assert.deepEqual(original.players[0].hand, hands[0].map(card));
    assert.strictEqual(play(1, 'S-3'), state);
    state = play(1, 'H-13');
    state = play(2, 'H-12');
    state = play(3, 'S-4');
    state = play(4, 'H-11');
    if (n === 6) state = play(5, 'H-10');
    assert.equal(state.currentTrick.length, n);
    assert.strictEqual(play(n - 1, hands[n - 1][1]), state);
    const completed = dispatch(state, 'COMPLETE_TRICK');
    assert.equal(completed.lastTrickWinner, 3);
    assert.equal(completed.currentTurn, 3);
    assert.equal(completed.trickLeader, 3);
    assert.equal(completed.currentTrick.length, 0);
    assert.equal(completed.ledSuit, null);
    assert.equal(completed.players[3].capturedCards.length, n);
    assert.equal(cardPoints(completed.players[3].capturedCards), 75);
    assert.equal(completed.players[3].tricksWon, 1);
    assert.equal(completed.completedTricks.length, 1);
    assert.strictEqual(dispatch(completed, 'COMPLETE_TRICK'), completed);
  });

  test(`${n} players: seeded legal computer rounds progress to scoring`, () => {
    for (let seed = 1; seed <= 12; seed++) withRandom(randomStream(seed), () => {
      // Explicit legal openings test contracts and play without relying on
      // random initial hand strength to choose a contract.
      let state = playing(n, [220, 275, 335, 350][seed % 4]);
      let decisions = 0;
      while (state.gamePhase === 'PLAYING') {
        assert(++decisions <= n * numTricks(n) + numTricks(n) * 2);
        if (state.currentTrick.length === n) {
          state = dispatch(state, 'COMPLETE_TRICK');
          if (state.completedTricks.length === numTricks(n) || bidderCannotMakeBid(state)) {
            state = dispatch(state, 'END_ROUND');
          }
          continue;
        }
        const seat = state.currentTurn;
        const hand = state.players[seat].hand;
        const chosen = aiChooseCard(hand, state.ledSuit, state.trumpSuit,
          state.currentTrick.map(p => p.card), state.currentTrick, seat, knownTeamsForPlayer(state, seat));
        assert(chosen);
        assert(getPlayableCards(hand, state.ledSuit).some(c => c.id === chosen.id));
        const next = dispatch(state, 'PLAY_CARD', { playerIndex: seat, cardId: chosen.id });
        assert.notStrictEqual(next, state, `seed ${seed}, turn ${seat}`);
        state = next;
      }
      assert.equal(state.gamePhase, 'GAME_OVER');
      assert.equal(state.roundScores.bidderTeam + state.roundScores.opposition,
        cardPoints(state.players.flatMap(p => p.capturedCards)));
      const accounted = [...state.players.flatMap(p => p.hand), ...state.players.flatMap(p => p.capturedCards)];
      assert.equal(accounted.length, n * handSizeFull(n));
      assert.equal(new Set(ids(accounted)).size, accounted.length);
      assert.equal(cardPoints(accounted), 350);
    });
  });
}

test('invalid and non-step bids cannot alter auction state', () => {
  let state = start(5);
  for (const amount of [219, 351, 223, 222.5, NaN, Infinity, '225', null]) assert.strictEqual(bid(state, amount), state);
  state = bid(state, 220);
  assert.equal(state.currentBid, 220);
  assert.equal(state.biddingTurn, 1);
  assert.strictEqual(bid(state, 220), state);
  assert.strictEqual(bid(state, 224), state);
  assert.equal(bid(state, 225).currentBid, 225);
});

test('bid strip offers no equal 350 bid and keeps pass available', () => {
  assert.equal(nextBidAmount(null), 220);
  assert.equal(nextBidAmount(345), 350);
  assert.equal(nextBidAmount(350), 355);
  const amounts = html => [...html.matchAll(/>(\d+)<\/button>/g)].map(match => Number(match[1]));
  assert.deepEqual(amounts(renderBidControls(340)), [345, 350]);
  assert.deepEqual(amounts(renderBidControls(345)), [350]);
  const max = renderBidControls(350);
  assert.deepEqual(amounts(max), []);
  assert.match(max, /<button[^>]*disabled=""[^>]*aria-label="Bid"/);
  assert.match(max, /aria-label="Pass"/);
});

test('trump must be valid and cannot be replaced after selection', () => {
  const state = contract(5);
  assert.strictEqual(dispatch(state, 'DEAL_REMAINING'), state);
  assert.strictEqual(dispatch(state, 'CHOOSE_TRUMP', { suit: 'invalid' }), state);
  const chosen = dispatch(state, 'CHOOSE_TRUMP', { suit: 'H' });
  assert.equal(chosen.trumpSuit, 'H');
  assert.strictEqual(dispatch(chosen, 'CHOOSE_TRUMP', { suit: 'S' }), chosen);
});

test('3 of spades is worth 50 but its trick rank remains below 4', () => {
  assert.equal(cardPoints([card('S-3')]), 50);
  assert.equal(getTrickWinner([
    { playerIndex: 0, card: card('S-3') }, { playerIndex: 1, card: card('S-4') },
  ], 'S', 'S').playerIndex, 1);
  assert.equal(getTrickWinner([
    { playerIndex: 0, card: card('H-13') }, { playerIndex: 1, card: card('C-14') },
    { playerIndex: 2, card: card('H-14') },
  ], 'H', 'S').playerIndex, 2);
});

test('computer calls use only own hand and canonical card order', () => {
  const hand = ['S-3', 'S-14'].map(card);
  assert.deepEqual(ids(aiChooseCallCards(hand, 5, 260, 'S')), ['S-13']);
  assert.deepEqual(ids(aiChooseCallCards(hand, 5, 335, 'S')), ['S-13', 'H-14', 'C-14']);
  assert(!ids(getCallableCards(hand, 5)).includes('H-2'));
  assert(!ids(getCallableCards(hand, 6)).includes('S-2'));
  assert.equal(aiChooseTrump(['S-14', 'S-13', 'H-4'].map(card)), 'S');
});

test('computer card choices cannot depend on undisclosed secret teams or hands', () => {
  let state = playing(5);
  state = {
    ...state, bidWinner: 3, currentTurn: 2, ledSuit: 'H', partnerCards: [card('S-7')],
    currentTrick: [{ playerIndex: 0, card: card('H-13') }, { playerIndex: 1, card: card('H-4') }],
    players: state.players.map((p, i) => ({ ...p,
      hand: (i === 2 ? ['H-12', 'H-11', 'H-5', 'C-9'] : ['S-8']).map(card),
    })),
  };
  const choose = s => aiChooseCard(s.players[2].hand, s.ledSuit, s.trumpSuit,
    s.currentTrick.map(p => p.card), s.currentTrick, 2, knownTeamsForPlayer(s, 2));
  const worldA = { ...state, bidderTeamIndices: [3, 4] };
  const worldB = { ...state, bidderTeamIndices: [3, 0],
    players: state.players.map((p, i) => i === 2 ? p : ({ ...p, hand: ['C-14', 'D-13'].map(card) })),
  };
  assert.deepEqual(knownTeamsForPlayer(worldA, 2), [null, null, 'opposition', 'bidder', null]);
  assert.deepEqual(knownTeamsForPlayer(worldA, 2), knownTeamsForPlayer(worldB, 2));
  assert.equal(choose(worldA).id, 'H-5');
  assert.equal(choose(worldB).id, 'H-5');
});

test('partners become known through held or played called cards, without canonical teams', () => {
  let state = playing(5, 275);
  state = { ...state, bidWinner: 0, bidderTeamIndices: [], partnerCards: [card('S-7'), card('H-7')],
    currentTrick: [{ playerIndex: 1, card: card('S-7') }], completedTricks: [],
    players: state.players.map((p, i) => ({ ...p, hand: (i === 2 ? ['H-7'] : ['C-7']).map(card) })),
  };
  assert.equal(knownTeamFor(state, 0), 'bidder');
  assert.equal(knownTeamFor(state, 1), 'bidder');
  assert.equal(knownTeamFor(state, 2), null);
  assert.deepEqual(knownTeamsForPlayer(state, 2), ['bidder', 'bidder', 'bidder', 'opposition', 'opposition']);
  assert.deepEqual(knownTeamsForPlayer(state, 3), ['bidder', 'bidder', null, 'opposition', null]);
  state = { ...state, currentTrick: [...state.currentTrick, { playerIndex: 2, card: card('H-7') }] };
  assert(partnersRevealed(state));
  assert.equal(knownTeamFor(state, 2), 'bidder');
  assert.equal(knownTeamFor(state, 3), 'opposition');
});

test('host authorizes contract choices only for bidder and keeps deal bookkeeping local', () => {
  let state = contract(5);
  state = { ...state, players: state.players.map(p => ({ ...p, isHuman: true })) };
  const trump = { type: 'CHOOSE_TRUMP', payload: { suit: 'D' } };
  assert(isAuthorizedClientAction(state, 0, trump));
  assert(!isAuthorizedClientAction(state, 2, trump));
  assert(!isAuthorizedClientAction(state, 0, { type: 'DEAL_REMAINING' }));
  state = dispatch(dispatch(state, 'CHOOSE_TRUMP', { suit: 'D' }), 'DEAL_REMAINING');
  const calls = { type: 'CALL_PARTNERS', payload: { cardIds: [state.players[1].hand[0].id] } };
  assert(isAuthorizedClientAction(state, 0, calls));
  assert(!isAuthorizedClientAction(state, 2, calls));
  for (const action of [null, {}, { type: 'CALL_PARTNERS' }, { type: 'CALL_PARTNERS', payload: { cardIds: 'S-7' } },
    { type: 'CALL_PARTNERS', payload: { cardIds: [7] } }, { type: 'END_ROUND', payload: {} }]) {
    assert(!isAuthorizedClientAction(state, 0, action));
  }
  const bidding = { ...start(5), players: state.players };
  assert(isAuthorizedClientAction(bidding, 0, { type: 'PLACE_BID', payload: { playerIndex: 0, amount: 220 } }));
  assert(!isAuthorizedClientAction(bidding, 1, { type: 'PLACE_BID', payload: { playerIndex: 0, amount: 220 } }));
  assert(!isAuthorizedClientAction(bidding, 0, { type: 'PASS_BID', payload: {} }));
  assert(!isAuthorizedClientAction(bidding, 0, { type: 'SEND_CHAT', payload: { playerIndex: 2, text: 'spoof' } }));
});

test('round ending obeys completed-trick and impossible-bid boundaries', () => {
  assert.strictEqual(dispatch(INITIAL_STATE, 'END_ROUND'), INITIAL_STATE);
  const bidding = start(5);
  assert.strictEqual(dispatch(bidding, 'END_ROUND'), bidding);
  let state = playing(5, 275);
  state = { ...state, bidderTeamIndices: [0, 1], partnerCards: [card('S-7'), card('H-7')],
    completedTricks: [{ leaderIndex: 1, ledSuit: 'S', winnerIndex: 2,
      plays: [{ playerIndex: 1, card: card('S-7') }, { playerIndex: 1, card: card('H-7') }] }],
    players: state.players.map((p, i) => ({ ...p,
      capturedCards: (i === 2 ? ['S-3', 'H-14'] : []).map(card),
    })),
  };
  // Opposition at exactly 350 - bid is insufficient to rule out the bid.
  assert.equal(cardPoints(state.players[2].capturedCards), 75);
  assert(!bidderCannotMakeBid(state));
  assert.strictEqual(dispatch(state, 'END_ROUND'), state);
  state = { ...state, players: state.players.map((p, i) => i === 2
    ? ({ ...p, capturedCards: [...p.capturedCards, card('C-11')] }) : p) };
  assert(bidderCannotMakeBid(state));
  const inTrick = { ...state, currentTrick: [{ playerIndex: 3, card: card('D-3') }] };
  assert.strictEqual(dispatch(inTrick, 'END_ROUND'), inTrick);
  const hiddenPartner = { ...state, completedTricks: [{ ...state.completedTricks[0],
    plays: state.completedTricks[0].plays.slice(0, 1) }] };
  assert(!bidderCannotMakeBid(hiddenPartner));
  assert.strictEqual(dispatch(hiddenPartner, 'END_ROUND'), hiddenPartner);
  const ended = dispatch(state, 'END_ROUND');
  assert.equal(ended.gamePhase, 'GAME_OVER');
  assert.deepEqual(ended.roundScores, { bidderTeam: 0, opposition: 90 });
  assert.strictEqual(dispatch(ended, 'END_ROUND'), ended);
});

test('scoring includes every called-card holder and exact bids count as made', () => {
  let state = playing(5);
  const deck = createDeck(5);
  const bidderCards = ['S-3', 'S-14', 'H-14', 'C-14', 'D-14', 'S-13', 'H-13', 'S-12', 'H-12', 'S-11'].map(card);
  assert.equal(cardPoints(bidderCards), 235);
  const captured = new Set(ids(bidderCards));
  const makeState = value => ({ ...state, bidValue: value, bidderTeamIndices: [0, 1],
    completedTricks: Array.from({ length: 10 }, () => ({ leaderIndex: 0, ledSuit: 'S', plays: [], winnerIndex: 0 })),
    players: state.players.map((p, i) => ({ ...p, hand: [], capturedCards: i === 0 ? bidderCards.slice(0, 5)
      : i === 1 ? bidderCards.slice(5) : i === 2 ? deck.filter(c => !captured.has(c.id)) : [] })),
  });
  const made = dispatch(makeState(235), 'END_ROUND');
  assert.deepEqual(made.roundScores, { bidderTeam: 235, opposition: 115 });
  assert(made.gameLog.some(line => line.endsWith('made the bid')));
  const missed = dispatch(makeState(240), 'END_ROUND');
  assert(missed.gameLog.some(line => line.endsWith('missed the bid')));
  const earlyMade = { ...makeState(220), completedTricks: makeState(220).completedTricks.slice(0, 4) };
  assert.strictEqual(dispatch(earlyMade, 'END_ROUND'), earlyMade);
  const lobby2 = dispatch(made, 'RETURN_TO_LOBBY', { playerIndex: 0 });
  assert.equal(lobby2.gamePhase, 'LOBBY');
  assert.equal(lobby2.dealerIndex, 0);
  assert.deepEqual(lobby2.roundScores, { bidderTeam: 0, opposition: 0 });
  const next = dispatch(lobby2, 'START_ROUND');
  assert.equal(next.biddingTurn, 1);
});

test('player and spectator snapshots omit hidden hands, deck and partner assignments', () => {
  const state = playing(5, 335);
  const before = structuredClone(state);
  const view = stateForSeat(state, 2);
  assert.deepEqual(view.players[2].hand, state.players[2].hand);
  assert.deepEqual(view.deck, []);
  assert.deepEqual(view.bidderTeamIndices, [state.bidWinner]);
  for (const p of view.players) if (p.id !== 2) {
    assert.equal(p.hand.length, state.players[p.id].hand.length);
    assert(p.hand.every(c => c.rank === 0 && c.id.startsWith('hidden-')));
    for (const privateCard of state.players[p.id].hand) assert(!ids(p.hand).includes(privateCard.id));
  }
  const spectator = stateForSeat(state, null);
  assert(spectator.players.every(p => p.hand.every(c => c.rank === 0)));
  assert.deepEqual(spectator.bidderTeamIndices, [state.bidWinner]);
  assert.deepEqual(state, before);
  const ended = { ...state, gamePhase: 'GAME_OVER' };
  assert.deepEqual(stateForSeat(ended, null).bidderTeamIndices, state.bidderTeamIndices);
  assert.deepEqual(stateForSeat(ended, null).players[0].hand, state.players[0].hand);
});

test('every seat and spectator receives only the public undealt count', () => {
  for (const n of [5, 6]) {
    const state = start(n);
    assert(state.deck.length > 0);
    for (const seat of [...Array(n).keys(), null]) {
      const view = stateForSeat(state, seat);
      assert.deepEqual(view.deck, []);
      assert.equal(view.undealtCount, state.deck.length);
      const payload = JSON.stringify(view);
      for (const undealt of state.deck) assert(!payload.includes(`"${undealt.id}"`));
    }
    const full = dealt(n);
    assert.equal(stateForSeat(full, 0).undealtCount, 0);
    assert.equal(stateForSeat(full, null).undealtCount, 0);
  }
});

test('redacted client play follows authenticated public moves through a completed trick', () => {
  for (const n of [5, 6]) {
    let host = playing(n);
    let client = stateForSeat(host, 2);
    for (let move = 0; move < n; move++) {
      const seat = host.currentTurn;
      const chosen = getPlayableCards(host.players[seat].hand, host.ledSuit)[0];
      host = dispatch(host, 'PLAY_CARD', { playerIndex: seat, cardId: chosen.id });
      const previous = client;
      client = applyPublicPlay(client, seat, chosen);
      assert.notStrictEqual(client, previous);
      assert.deepEqual(client.currentTrick, host.currentTrick);
      assert.equal(client.currentTurn, host.currentTurn);
      assert.equal(client.players[seat].hand.length, host.players[seat].hand.length);
      assert.strictEqual(applyPublicPlay(client, seat, chosen), client);
    }
    host = dispatch(host, 'COMPLETE_TRICK');
    client = dispatch(client, 'COMPLETE_TRICK');
    assert.equal(client.lastTrickWinner, host.lastTrickWinner);
    assert.deepEqual(client.completedTricks, host.completedTricks);
    assert.deepEqual(client.players.map(p => p.capturedCards), host.players.map(p => p.capturedCards));
  }
});
