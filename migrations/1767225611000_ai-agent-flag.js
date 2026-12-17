/* eslint-disable camelcase */

exports.shorthands = undefined;

// The AI phone agent (a voice agent that takes calls) is on hold: no speech engine we tested is
// reliable for Nepali on a phone line (docs/DECISIONS.md). Nothing is removed. This flag only
// controls whether the dashboard shows the "AI Calls" tab and its counter; the sessions and AI
// tool endpoints keep working exactly as before. Off by default; switch it on per restaurant.
exports.up = (pgm) => {
  pgm.addColumn('restaurants', {
    ai_agent_enabled: { type: 'boolean', notNull: true, default: false },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('restaurants', 'ai_agent_enabled');
};
