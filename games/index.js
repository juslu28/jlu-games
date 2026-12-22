// Registry of games. To add a game, give it a folder under games/ with a
// table module (createTable) and a public/ folder, then list it here.

import { createTable as createBlackjackPoker, BUY_IN_MIN, BUY_IN_MAX } from './blackjack-poker/table.js';
import { createTable as createPartition } from './partition/table.js';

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
  partition: {
    name: 'Partition',
    createTable: createPartition,
    /** mode: 'online' (one device each) or 'local' (everyone on one device); players: 2 or 3. */
    cleanSettings(raw = {}) {
      return { mode: raw.mode === 'local' ? 'local' : 'online', players: Number(raw.players) === 3 ? 3 : 2 };
    },
  },
};
