<img src="public/icon.svg" alt="350 logo" width="80" height="80" />

# 350

A web-based version of **350**, a 5- or 6-player partnership trick-taking card game with bidding and called partners. Play against AI opponents or with friends in a shared room.

## Rules

### Players and cards

350 is played by **five or six** players. Partnerships are not fixed; they are formed each round through "calling" cards. The game uses a standard 52-card deck with the small cards removed:

- **5 players**: remove the 2 of Hearts and 2 of Diamonds (50 cards).
- **6 players**: remove all four 2s (48 cards).

Card strength within a suit, **high → low**: A, K, Q, J, 10, 9, 8, 7, 6, 5, 4, 3 (and 2 where applicable).

Card points (count for the team that wins the trick):

| Card | Points |
| --- | --- |
| 3 of Spades (3♠) | 50 |
| Ace | 25 |
| King | 20 |
| Queen | 15 |
| Jack | 15 |
| Other (2–10, excluding 3♠) | 0 |

Total points in the deck = **350**.

### Deal and bidding

Deal and play are clockwise. The dealer rotates clockwise each round. Initial deal is 5 cards (5p) or 4 cards (6p) per player.

- The player to the dealer's left bids first.
- Legal bids range from **220** to **350**.
- Bids must be multiples of **5**.
- Each new bid must strictly exceed the previous high bid.
- A pass is permanent. Once you pass, you are out of the auction.
- If everyone passes, the hand is redealt by the next dealer.

The last remaining bidder wins the auction. They choose a **trump suit**, openly. The dealer then deals the rest of the deck so that everyone has a full hand of **10** (5p) or **8** (6p) cards.

### Calling partners

Based on the winning bid, the bidder calls a number of cards from outside their hand:

| Bid | Cards to call |
| --- | --- |
| 220–270 | 1 |
| 275–330 | 2 |
| 335–350 | 3 |

Whoever holds a called card joins the bidder's team for the round. Team identities are kept secret during play (often inferred from gameplay) and revealed at round end.

### Play

The bid winner leads the first trick. Players must follow the led suit if able. Otherwise, any card may be played, including a trump. The highest trump wins the trick; if no trumps were played, the highest card of the led suit wins. The trick winner leads the next trick.

### Scoring

When the round ends, each team totals the card points from the tricks they captured.

- If the bidder team's total is **at or above** their bid, they make the bid and win the round.
- If the bidder team falls short, they miss the bid and the opposition wins the round.

Each round is a fresh game; no game points carry over. A round may end after a completed trick once all called cards have been played and the opposition has captured more than **350 minus the bid** points, making the bid impossible. Otherwise all tricks are played, including when the bidder team has already reached its bid.

## Run locally

**Prerequisites**: Node.js, pnpm.

```bash
pnpm install
pnpm run dev
```

## Multiplayer invitations

Create a room and share its complete invitation (`ROOM.PUBLICKEY`), then paste it into the join field. The invitation pins the host's identity; a four-character room code alone cannot join a room. Share the invitation through a channel you trust.

Messages use pairwise WebCrypto encryption and authenticated player identities over MQTT. Each player receives their own hand and public information; spectators receive public information. The undealt deck and unrevealed partner assignments stay on the host. At game end, the teams and remaining hands are revealed.

The host runs the rules and holds every hand, so players must trust the host. The public broker can still interrupt or block traffic. Saved sessions keep private identity keys locally so players and hosts can resume; clients reauthenticate when the host reconnects. Rooms from the older plaintext protocol must be created again.

## Verify changes

`npm test` runs the rules, encrypted transport and App integration tests. App tests use a local fake broker with real WebCrypto, including host restore and full rounds; they send no messages to the public broker. Run `npx tsc --noEmit` and `npm run build` for type and production checks.
