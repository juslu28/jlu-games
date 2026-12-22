# jlu-games

Small multiplayer games to play with friends in the browser. One person creates a
table, everyone else joins with a 4-letter code. No accounts.

## Games

| Game | Players | Folder |
| --- | --- | --- |
| Blackjack Poker | 2–5 | `games/blackjack-poker` |
| Partition | 2–3 | `games/partition` |

### Blackjack Poker

Get your cards as close to the round's limit as you can without going over, and
bet on it like poker.

1. Everyone antes 1 chip.
2. A die sets the limit for the round: 5 to 12.
3. Each player gets 3 cards face down and chooses one to show.
4. First betting round: check, bet, call, raise or fold. No-limit, minimum raise 1, with side pots.
5. Hit or stay, one card at a time in turn order. Hit cards are face up and a stay is final.
6. Second betting round.
7. Showdown: closest to the limit without going over wins. Same total: more cards wins. Still tied: split.

The deck has 35 cards: one 7, two 6s, three 5s, four 4s, five 3s, six 2s, seven 1s
and seven −1s. It is a cash game: the table creator sets the buy-in, players who
run out of chips can buy in again, and the ledger shows who is up and down.

### Partition

A territory game on a 7×7 grid, played online with a room code or with everyone
sharing one device. On your turn you move one counter, then build a wall on one
side of the square it landed on.

- **Square counter:** 1 or 2 squares in a straight line.
- **Round counter:** 1 square, then optionally turn left or right for 1 more.
- Counters cannot pass through walls or other counters.
- The game ends as soon as walls separate every player's counters from everyone
  else's. You score the squares in the areas that hold your counters; the most
  squares wins, and the largest single area breaks a tie.
- **3 players** (red, yellow, blue): one square and one round counter each, placed
  in turn, plus one wall breaker each, which removes a wall in the moving counter's path.
- **2 players** (red, blue): two of each; round counters start in fixed spots.
- 90 seconds per turn. Out of time means the turn is skipped, or a random wall is
  placed if you had already moved.

## Run it on your computer

Needs [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
```

```bash
npm start
```

Then open http://localhost:3000. To try a game alone, open the table link in
several tabs and add `&as=anything` to the address in each one so every tab is a
different player.

```bash
npm test
```

## Put it online (free)

The repo includes a `render.yaml` blueprint for [Render](https://render.com):

1. Sign in to Render with GitHub.
2. New → Blueprint → choose this repository → Apply.
3. Share the `https://….onrender.com` address it gives you.

On the free plan the server goes to sleep after 15 minutes with nobody on it and
takes about a minute to wake up on the next visit. Games are kept in memory only,
so a sleep or restart clears any tables. To switch it off completely, suspend or
delete the service in the Render dashboard.

## How it is organised

```
server/index.js            web server, table codes, WebSocket relay (shared by all games)
public/                    home page with the list of games
games/index.js             registry of games
games/blackjack-poker/
  engine.js                the rules, as pure functions (no network, no timers)
  table.js                 seats, buy-ins, dealing, turn timers, what each player may see
  public/                  the game screen (plain HTML, CSS and JavaScript, no build step)
  *.test.js                tests
games/partition/
  engine.js                the rules: moves, walls, wall breaker, areas and scoring
  table.js                 online seats or one shared device, and the turn clock
  public/                  the game screen
  *.test.js                tests
```

The server deals the cards and only ever sends a player their own face-down cards,
so nobody can peek through the browser's developer tools.

To add another game, give it a folder under `games/` with a table module and a
`public/` folder, list it in `games/index.js`, and add a card to `public/index.html`.
