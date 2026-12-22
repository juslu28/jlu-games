// Registry of games. To add a game, give it a folder under games/ with a
// table module (createTable) and a public/ folder, then list it here.

import { createTable as createBlackjackPoker, BUY_IN_MIN, BUY_IN_MAX } from './blackjack-poker/table.js';

export const games = {
  'blackjack-poker': {
    name: 'Blackjack Poker',
    createTable: createBlackjackPoker,
    /** Keep only the settings a room creator may choose. */
    cleanSettings(raw = {}) {
      const buyIn = Math.round(Number(raw.buyIn));
      return { buyIn: Number.isFinite(buyIn) ? Math.min(BUY_IN_MAX, Math.max(BUY_IN_MIN, buyIn)) : 50 };
    },
  },
};
