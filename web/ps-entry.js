// The parts of Pokémon Showdown the engine uses, without the Node-only modules of its full index.
const { Battle } = require('../vendor/pokemon-showdown/dist/sim/battle');
const { Dex } = require('../vendor/pokemon-showdown/dist/sim/dex');
const { Teams } = require('../vendor/pokemon-showdown/dist/sim/teams');
const { TeamValidator } = require('../vendor/pokemon-showdown/dist/sim/team-validator');
const { PRNG } = require('../vendor/pokemon-showdown/dist/sim/prng');
module.exports = { Battle, Dex, Teams, TeamValidator, PRNG };
