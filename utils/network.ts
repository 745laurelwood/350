import type { GameState } from '../types';
import { Suit } from '../types';
import type { Action } from '../gameReducer';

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
