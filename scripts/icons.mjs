// Copies the Lucide icons the UI uses into the inline SVG sprite in public/index.html.
// Run after changing the list: npm run icons   (Lucide is ISC-licensed: https://lucide.dev)
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const ICONS = [
  // avatars (order matters: index = avatar id)
  'cat', 'dog', 'bird', 'fish', 'rabbit', 'squirrel', 'turtle', 'snail',
  'panda', 'rat', 'bug', 'origami', 'ghost', 'skull', 'rocket', 'gem',
  // reactions (order matters: index = emote id)
  'laugh', 'angry', 'eye', 'flame', 'thumbs-up', 'thumbs-down', 'party-popper', 'hand-metal',
  // UI
  'crown', 'trophy', 'medal', 'shield', 'shield-check', 'circle-alert', 'hourglass', 'check', 'x', 'flag',
  'volume-2', 'volume-x', 'sun', 'moon', 'smile-plus', 'smile', 'lock', 'arrow-right', 'star', 'brain', 'skull',
  'repeat-2', 'layers', 'scale', 'zap', 'timer', 'target', 'drama', 'search', 'coins', 'swords',
  'heart-crack', 'badge-check', 'users', 'user-plus', 'music', 'eye-off', 'sparkles', 'circle-check', 'droplet', 'flame',
];

const require = createRequire(import.meta.url);
const dir = path.join(path.dirname(require.resolve('lucide-static/package.json')), 'icons');
const symbols = [...new Set(ICONS)].map(name => {
  const svg = readFileSync(path.join(dir, `${name}.svg`), 'utf8');
  const inner = svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '').replace(/\s*\n\s*/g, '');
  return `    <symbol id="i-${name}" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</g></symbol>`;
});

const file = new URL('../public/index.html', import.meta.url);
const html = readFileSync(file, 'utf8');
const start = '<!-- lucide:start -->', end = '<!-- lucide:end -->';
if (!html.includes(start)) throw new Error(`Add ${start} ${end} inside the sprite <svg> in index.html`);
const out = html.replace(new RegExp(`${start}[\\s\\S]*?${end}`), `${start}\n${symbols.join('\n')}\n    ${end}`);
writeFileSync(file, out);
console.log(`Wrote ${symbols.length} icons into public/index.html`);
