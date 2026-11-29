import { Card, GameState, Player, Suit, TrickPlay } from '../types';
import { getTrickStrength, getPointsForCard, TOTAL_DECK_POINTS } from '../rules';

/** Cards a player may legally play given the current trick state. */
export const getPlayableCards = (
  hand: Card[],
  ledSuit: Suit | null,
): Card[] => {
  if (!ledSuit) return [...hand];
  const sameSuit = hand.filter(c => c.suit === ledSuit);
  if (sameSuit.length > 0) return sameSuit;
  return [...hand];
};

export const canFollowSuit = (hand: Card[], suit: Suit): boolean =>
  hand.some(c => c.suit === suit);

/** Determines the winner of a completed trick.
 *  - Highest trump wins if any trumps were played.
 *  - Otherwise, highest card of the led suit wins. */
export const getTrickWinner = (
  plays: TrickPlay[],
  ledSuit: Suit,
  trumpSuit: Suit | null,
): TrickPlay => {
  if (trumpSuit && plays.some(p => p.card.suit === trumpSuit)) {
    const trumps = plays.filter(p => p.card.suit === trumpSuit);
    return trumps.reduce((best, p) =>
      getTrickStrength(p.card.rank) > getTrickStrength(best.card.rank) ? p : best,
    );
  }
  const sameSuit = plays.filter(p => p.card.suit === ledSuit);
  if (sameSuit.length === 0) {
    return plays.reduce((best, p) =>
      getTrickStrength(p.card.rank) > getTrickStrength(best.card.rank) ? p : best,
    );
  }
  return sameSuit.reduce((best, p) =>
    getTrickStrength(p.card.rank) > getTrickStrength(best.card.rank) ? p : best,
  );
};

export const cardPoints = (cards: Card[]): number =>
  cards.reduce((s, c) => s + getPointsForCard(c), 0);

export const playerCapturedPoints = (player: Player): number =>
  cardPoints(player.capturedCards);

export type Team = 'bidder' | 'opposition';

/** True once every called partner card has been played, fully exposing
 *  bidder-team membership to the table. */
export const partnersRevealed = (state: GameState): boolean => {
  if (state.gamePhase !== 'PLAYING' && state.gamePhase !== 'GAME_OVER') return false;
  if (state.partnerCards.length === 0) return false;
  const played = new Set<string>();
  for (const t of state.completedTricks) {
    for (const p of t.plays) played.add(p.card.id);
  }
  for (const p of state.currentTrick) played.add(p.card.id);
  return state.partnerCards.every(c => played.has(c.id));
};

/** Returns 'bidder' | 'opposition' if a player's team is publicly known by
 *  this point in the round, otherwise null. The reveal is progressive:
 *   - the bidder themselves is "blue" the moment the auction settles;
 *   - a partner becomes "blue" as soon as they play one of the called cards;
 *   - other players stay neutral until every called card has surfaced, at
 *     which point the un-blued players are exposed as opposition;
 *   - on GAME_OVER everything is laid bare. */
export const knownTeamFor = (
  state: GameState,
  playerIndex: number,
): Team | null => {
  if (state.bidWinner < 0) return null;

  if (state.gamePhase === 'GAME_OVER' && state.bidderTeamIndices.length > 0) {
    return state.bidderTeamIndices.includes(playerIndex) ? 'bidder' : 'opposition';
  }

  if (playerIndex === state.bidWinner) return 'bidder';

  // Public membership follows played called cards, independent of the
  // authoritative team list used for scoring.
  const calledIds = new Set(state.partnerCards.map(c => c.id));
  const plays = [...state.completedTricks.flatMap(t => t.plays), ...state.currentTrick];
  if (plays.some(p => p.playerIndex === playerIndex && calledIds.has(p.card.id))) return 'bidder';

  // Not on the bidder team. Reveal as opposition only when the bidder team
  // is fully exposed (every called card has been played).
  return partnersRevealed(state) ? 'opposition' : null;
};

/** Team information available to one seat: its own hand and public plays. */
export const knownTeamsForPlayer = (state: GameState, playerIndex: number): (Team | null)[] => {
  const teams = state.players.map(p => knownTeamFor(state, p.id));
  if (state.gamePhase !== 'PLAYING' || state.partnerCards.length === 0) return teams;

  const held = new Set(state.players[playerIndex].hand.map(c => c.id));
  const plays = [...state.completedTricks.flatMap(t => t.plays), ...state.currentTrick];
  const played = new Set(plays.map(p => p.card.id));
  teams[playerIndex] = playerIndex === state.bidWinner
    || state.partnerCards.some(c => held.has(c.id)
      || plays.some(p => p.playerIndex === playerIndex && p.card.id === c.id))
    ? 'bidder' : 'opposition';

  // If every called card is played or in this seat's hand, no other
  // unrevealed player can be a partner.
  if (state.partnerCards.every(c => held.has(c.id) || played.has(c.id))) {
    return teams.map(team => team ?? 'opposition');
  }
  return teams;
};

/** Live point totals split by team. Both sides count, but the UI should only
 *  display these aggregates once partners are revealed. */
export const teamCardPoints = (state: GameState): { bidder: number; opposition: number } => {
  const bidderSet = new Set(state.bidderTeamIndices);
  let bidder = 0;
  let opposition = 0;
  for (const p of state.players) {
    const pts = playerCapturedPoints(p);
    if (bidderSet.has(p.id)) bidder += pts;
    else opposition += pts;
  }
  return { bidder, opposition };
};

/** True once the bidder team is fully exposed and the opposition has
 *  already captured strictly more than (350 - bid) points: the bidder team
 *  can never reach their target, so the round is over. */
export const bidderCannotMakeBid = (state: GameState): boolean => {
  if (state.bidValue <= 0) return false;
  if (!partnersRevealed(state)) return false;
  const { opposition } = teamCardPoints(state);
  return opposition > TOTAL_DECK_POINTS - state.bidValue;
};
