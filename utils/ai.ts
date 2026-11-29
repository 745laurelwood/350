import { Card, Suit, TrickPlay } from '../types';
import { MIN_BID, MAX_BID, BID_STEP, partnerCardsForBid, getPointsForCard, getTrickStrength, nextBidAmount } from '../rules';
import { getPlayableCards, Team } from './gameLogic';
import { getCallableCards } from './deck';

// ============================================================
// AI heuristics
// ============================================================

export function aiChooseBid(
  hand: Card[],
  currentBid: number | null,
): number | 'PASS' {
  // Hand-strength estimate: high-value cards + suit concentration.
  let strength = 0;
  for (const c of hand) {
    strength += getPointsForCard(c);
    if (c.rank === 14) strength += 10; // ace bump
  }
  // Suit concentration bonus: a long suit is worth a lot for trump.
  const counts: Record<string, number> = {};
  for (const c of hand) counts[c.suit] = (counts[c.suit] || 0) + 1;
  const maxCount = Math.max(...Object.values(counts));
  strength += maxCount * 8;

  // Map strength to a bid estimate. Initial-deal hands are small (4-5 cards),
  // so values cluster around 60-150. We extrapolate to a target bid.
  const estimate = Math.min(MAX_BID, Math.max(MIN_BID, MIN_BID + (strength - 60) * 1.5));
  const minToBid = nextBidAmount(currentBid);
  if (minToBid > MAX_BID || minToBid > estimate) return 'PASS';
  // Slight randomness: sometimes settle for the minimum to avoid runaway bids.
  if (Math.random() < 0.35) return minToBid;
  // Otherwise pick a step at or below estimate.
  const target = Math.max(minToBid, Math.floor(estimate / BID_STEP) * BID_STEP);
  return Math.min(MAX_BID, target);
}

export function aiChooseTrump(hand: Card[]): Suit {
  const suitScores: Record<string, number> = {};
  for (const c of hand) {
    suitScores[c.suit] = (suitScores[c.suit] || 0)
      + getPointsForCard(c)
      + getTrickStrength(c.rank);
  }
  let best: Suit = Object.keys(suitScores)[0] as Suit;
  let bestScore = -1;
  for (const [s, v] of Object.entries(suitScores)) {
    if (v > bestScore) { best = s as Suit; bestScore = v; }
  }
  return best;
}

export function aiChooseCallCards(
  hand: Card[],
  numPlayers: 5 | 6,
  bidValue: number,
  trumpSuit: Suit | null,
): Card[] {
  const required = partnerCardsForBid(bidValue);
  // Pool of cards outside bidder's hand. Prefer high-point cards:
  // Aces, Kings, especially the 3 of Spades if not held.
  // Canonical deck order breaks ties without reading other players' hands.
  const pool = getCallableCards(hand, numPlayers);
  // Score: card points + small bonus for trump cards (likely strong cards).
  pool.sort((a, b) => {
    const av = getPointsForCard(a) + (trumpSuit && a.suit === trumpSuit ? 5 : 0);
    const bv = getPointsForCard(b) + (trumpSuit && b.suit === trumpSuit ? 5 : 0);
    return bv - av;
  });
  return pool.slice(0, required);
}

export function aiChooseCard(
  hand: Card[],
  ledSuit: Suit | null,
  trump: Suit | null,
  trickCards: Card[],
  trickPlays: TrickPlay[],
  myIndex: number,
  knownTeams: (Team | null)[],
): Card | null {
  if (hand.length === 0) return null;
  const legal = getPlayableCards(hand, ledSuit);
  if (legal.length === 0) return hand[0];

  const myTeam = knownTeams[myIndex];

  const sloughScore = (c: Card) => getPointsForCard(c) + getTrickStrength(c.rank) * 0.05;

  // Leading
  if (!ledSuit) {
    // Lead a high card of a non-trump suit (or trump if loaded), prefer
    // strong cards to control the trick.
    const sortedByStrength = [...legal].sort((a, b) =>
      getTrickStrength(b.rank) - getTrickStrength(a.rank));
    return sortedByStrength[0];
  }

  // Following: compute current trick winner.
  const trumpsInTrick = trump ? trickCards.filter(c => c.suit === trump) : [];
  const currentBestCard = trumpsInTrick.length > 0
    ? trumpsInTrick.reduce((best, c) =>
        getTrickStrength(c.rank) > getTrickStrength(best.rank) ? c : best)
    : trickCards.filter(c => c.suit === ledSuit)
        .reduce((best, c) =>
          getTrickStrength(c.rank) > getTrickStrength(best.rank) ? c : best, trickCards[0]);

  const leaderPlay = trickPlays[0];
  const currentWinnerIndex = trumpsInTrick.length > 0
    ? trickPlays.filter(tp => tp.card.suit === trump)
        .reduce((best, tp) =>
          getTrickStrength(tp.card.rank) > getTrickStrength(best.card.rank) ? tp : best).playerIndex
    : trickPlays.filter(tp => tp.card.suit === ledSuit)
        .reduce((best, tp) =>
          getTrickStrength(tp.card.rank) > getTrickStrength(best.card.rank) ? tp : best, leaderPlay).playerIndex;
  // An unknown side is never treated as a partner. Only information this
  // seat has learned from its hand and the public play history is supplied.
  const partnerWinning = myTeam != null && myTeam === knownTeams[currentWinnerIndex]
    && currentWinnerIndex !== myIndex;

  const pickSlough = (pool: Card[]): Card => {
    const sorted = [...pool].sort((a, b) => sloughScore(a) - sloughScore(b));
    return partnerWinning ? sorted[sorted.length - 1] : sorted[0];
  };

  const canFollow = hand.some(c => c.suit === ledSuit);
  if (canFollow) {
    const suitCards = legal.filter(c => c.suit === ledSuit);
    const trumpAlreadyOnTrick = !!(trump && trickCards.some(c => c.suit === trump));
    const mustBeatSuit = !trumpAlreadyOnTrick;
    if (mustBeatSuit && !partnerWinning) {
      const winning = suitCards.filter(c =>
        getTrickStrength(c.rank) > getTrickStrength(currentBestCard.rank));
      if (winning.length > 0) {
        winning.sort((a, b) => getTrickStrength(a.rank) - getTrickStrength(b.rank));
        return winning[0];
      }
    }
    return pickSlough(suitCards);
  }

  // Can't follow. Trump if it helps and partner isn't already winning.
  if (trump && !partnerWinning) {
    const trumps = legal.filter(c => c.suit === trump);
    if (trumps.length > 0) {
      const currentBestTrump = trickCards.filter(c => c.suit === trump);
      const minStrength = currentBestTrump.length > 0
        ? Math.max(...currentBestTrump.map(c => getTrickStrength(c.rank)))
        : 0;
      const winningTrumps = trumps.filter(c => getTrickStrength(c.rank) > minStrength);
      if (winningTrumps.length > 0) {
        winningTrumps.sort((a, b) => getTrickStrength(a.rank) - getTrickStrength(b.rank));
        return winningTrumps[0];
      }
    }
  }

  // Slough off-suit. Prefer non-trump cards.
  const nonTrumpLegal = trump ? legal.filter(c => c.suit !== trump) : legal;
  if (nonTrumpLegal.length > 0) return pickSlough(nonTrumpLegal);
  return [...legal].sort((a, b) => sloughScore(a) - sloughScore(b))[0];
}
