import type { Card, GameState } from '../types';
import { Suit } from '../types';
import { gameReducer, type Action } from '../gameReducer';
import { knownTeamFor } from './gameLogic';

/** Keep public hand counts without serializing any hidden card identity. */
export const stateForSeat = (state: GameState, seat: number | null): GameState => ({
  ...state,
  deck: [],
  undealtCount: state.deck.length,
  players: state.players.map(p => ({
    ...p,
    hand: p.id === seat || state.gamePhase === 'GAME_OVER' ? p.hand
      : p.hand.map((_, index) => ({ id: `hidden-${p.id}-${index}`, suit: Suit.Spades, rank: 0 })),
  })),
  bidderTeamIndices: state.gamePhase === 'GAME_OVER' ? state.bidderTeamIndices
    : state.players.filter(p => knownTeamFor(state, p.id) === 'bidder').map(p => p.id),
});

/** Apply an already host-validated public card to a redacted client view.
 * Hidden cards cannot be used to infer or enforce follow suit on the client. */
export const applyPublicPlay = (state: GameState, playerIndex: number, card: Card): GameState => {
  const player = state.players[playerIndex];
  if (!player || state.currentTurn !== playerIndex) return state;
  if (player.hand.some(c => c.rank > 0)) {
    return gameReducer(state, { type: 'PLAY_CARD', payload: { playerIndex, cardId: card.id } });
  }
  if (player.hand.length === 0) return state;
  const publicState = { ...state, players: state.players.map(p => p.id === playerIndex ? { ...p, hand: [card] } : p) };
  const next = gameReducer(publicState, { type: 'PLAY_CARD', payload: { playerIndex, cardId: card.id } });
  if (next === publicState) return state;
  return { ...next, players: next.players.map(p => p.id === playerIndex
    ? { ...p, hand: player.hand.slice(1) } : p) };
};

/** Authorize a remote action for its seated sender before reducer dispatch.
 * This checks game permissions; the MQTT transport must establish identity. */
export const isAuthorizedClientAction = (
  state: GameState,
  senderIndex: number,
  action: unknown,
): action is Action => {
  if (!state.players[senderIndex]?.isHuman || !action || typeof action !== 'object') return false;
  const { type, payload } = action as { type?: string; payload?: any };
  if (!payload || typeof payload !== 'object') return false;

  switch (type) {
    case 'PLACE_BID':
      return payload.playerIndex === senderIndex && typeof payload.amount === 'number'
        && state.gamePhase === 'BIDDING' && state.biddingTurn === senderIndex;
    case 'PASS_BID':
      return payload.playerIndex === senderIndex
        && state.gamePhase === 'BIDDING' && state.biddingTurn === senderIndex;
    case 'CHOOSE_TRUMP':
      return senderIndex === state.bidWinner && state.gamePhase === 'CHOOSING_TRUMP'
        && !state.trumpSuit && Object.values(Suit).includes(payload.suit);
    case 'CALL_PARTNERS':
      return senderIndex === state.bidWinner && state.gamePhase === 'CALLING_PARTNERS'
        && Array.isArray(payload.cardIds) && payload.cardIds.every((id: unknown) => typeof id === 'string');
    case 'PLAY_CARD':
      return payload.playerIndex === senderIndex && typeof payload.cardId === 'string'
        && state.gamePhase === 'PLAYING' && state.currentTurn === senderIndex;
    case 'RETURN_TO_LOBBY':
      return payload.playerIndex === senderIndex && state.gamePhase === 'GAME_OVER';
    case 'SEND_CHAT':
      return payload.playerIndex === senderIndex && typeof payload.text === 'string';
    default:
      // DEAL_REMAINING and all other host bookkeeping stay local to the host.
      return false;
  }
};
