import { randomInt, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';

// Every adjective must read kindly next to every noun: some nouns are people's surnames.
export const ADJECTIVES = [
  'agile', 'amber', 'ample', 'autumn', 'bold', 'brave', 'breezy', 'bright', 'brisk', 'calm',
  'cheerful', 'clever', 'cosmic', 'cozy', 'crimson', 'curious', 'daring', 'dazzling', 'dreamy', 'eager',
  'elegant', 'epic', 'festive', 'friendly', 'gentle', 'gifted', 'gleaming', 'golden', 'graceful', 'happy',
  'hopeful', 'humble', 'jolly', 'jovial', 'keen', 'kind', 'lively', 'loyal', 'lucid', 'lucky',
  'magical', 'mellow', 'merry', 'mighty', 'misty', 'modest', 'nimble', 'noble', 'patient', 'peaceful',
  'plucky', 'polished', 'quiet', 'radiant', 'relaxed', 'serene', 'silver', 'sleepy', 'snowy', 'sparkling',
  'speedy', 'steady', 'stellar', 'sunny', 'swift', 'tidy', 'tranquil', 'upbeat', 'velvet', 'vibrant',
  'vivid', 'warm', 'wise', 'witty', 'wonderful', 'zen', 'zesty',
];

export const NOUNS = [
  // animals
  'badger', 'bison', 'crane', 'dolphin', 'falcon', 'finch', 'fox', 'gecko', 'hawk', 'heron',
  'ibex', 'jaguar', 'kestrel', 'koala', 'lark', 'lemur', 'lynx', 'marmot', 'narwhal', 'ocelot',
  'orca', 'osprey', 'otter', 'owl', 'panda', 'penguin', 'puffin', 'quokka', 'raven', 'robin',
  'seahorse', 'sparrow', 'tiger', 'toucan', 'turtle', 'walrus', 'wombat', 'wren',
  // places and things
  'aurora', 'canyon', 'cedar', 'comet', 'coral', 'forest', 'glacier', 'harbor', 'island', 'lagoon',
  'lantern', 'maple', 'meadow', 'meteor', 'nebula', 'orchid', 'prairie', 'river', 'summit', 'willow',
  // scientists and engineers
  'babbage', 'bohr', 'curie', 'darwin', 'einstein', 'euler', 'faraday', 'fermat', 'franklin', 'galileo',
  'gauss', 'hamilton', 'hopper', 'hypatia', 'kepler', 'lamarr', 'lovelace', 'maxwell', 'newton', 'noether',
  'pascal', 'raman', 'ramanujan', 'tesla', 'turing',
];

type Pick = (max: number) => number;

/** A friendly name in the style of Docker's containers, e.g. "brave-falcon". */
export function friendlyName(pick: Pick = randomInt): string {
  return `${ADJECTIVES[pick(ADJECTIVES.length)]}-${NOUNS[pick(NOUNS.length)]}`;
}

/**
 * Default tunnel name for this computer, e.g. "deskbridge-work-laptop-3fa9c1". Computer names
 * repeat ("MacBook-Pro"), so it ends in a random id, kept in the data folder so that a second
 * attempt finds the tunnel the first one made.
 */
export function machineTunnelName(dataDir: string, host = osHostname()): string {
  const file = join(dataDir, 'machine-id');
  let id = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  if (!/^[0-9a-f]{6}$/.test(id)) {
    id = randomBytes(3).toString('hex');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, id + '\n', { mode: 0o600 });
  }
  const slug = host
    .toLowerCase()
    .split('.')[0]
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 30)
    .replace(/^-+|-+$/g, '');
  return ['deskbridge', slug, id].filter(Boolean).join('-');
}
