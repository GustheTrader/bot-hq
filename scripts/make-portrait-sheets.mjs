#!/usr/bin/env node
/**
 * Draws the vector portrait sheets in web/public/portraits:
 *   construction-robots.svg: 12 robots for construction, service and build businesses
 *   tron-betting.svg:        12 neon "light-suit" figures for sports betting
 *
 * Each sheet is a 4×3 grid of 300×300 tiles, read by BotAvatar.tsx the same way as the PNG sheets (the tile order
 * matches the names in shared/portraits.ts). Run `node scripts/make-portrait-sheets.mjs` after changing a design.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'public', 'portraits');
const T = 300; // tile size
const COLS = 4;
const ROWS = 3;

const sheet = (title, defs, tiles) => `<svg xmlns="http://www.w3.org/2000/svg" width="${T * COLS}" height="${T * ROWS}" viewBox="0 0 ${T * COLS} ${T * ROWS}">
<title>${title}</title>
<defs>
<clipPath id="tile"><rect width="${T}" height="${T}"/></clipPath>
<filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
<filter id="soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="9"/></filter>
${defs}
</defs>
${tiles.map((t, i) => `<g transform="translate(${(i % COLS) * T} ${Math.floor(i / COLS) * T})"><g clip-path="url(#tile)">${t}</g></g>`).join('\n')}
</svg>
`;

const lin = (id, a, b, x2 = 0, y2 = 1) => `<linearGradient id="${id}" x1="0" y1="0" x2="${x2}" y2="${y2}"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
const rad = (id, a, b) => `<radialGradient id="${id}" cx="0.5" cy="0.38" r="0.75"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></radialGradient>`;

// ---------------------------------------------------------------------------------------------------------------
// Construction robots
// ---------------------------------------------------------------------------------------------------------------

const INK = '#141821';

/** Background: a night building site (crane, girders, lights) in the robot's colours. */
function site(k, p) {
  const lights = [[38, 70, 5], [262, 52, 4], [230, 118, 3], [58, 150, 3], [274, 160, 5], [20, 210, 4]]
    .map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r * 2.4}" fill="${p.light}" opacity="0.18" filter="url(#soft)"/><circle cx="${x}" cy="${y}" r="${r * 0.6}" fill="${p.light}" opacity="0.8"/>`).join('');
  return `<rect width="300" height="300" fill="url(#${k}bg)"/>
<g opacity="0.28" stroke="${p.line}" stroke-width="3" fill="none">
  <path d="M20 300 V40 M20 40 H190 M20 60 L60 40 M60 40 V60 M100 40 V60 M140 40 V60 M20 60 H190 M178 40 V110 M172 110 h12"/>
  <path d="M240 300 V180 H300 M240 210 H300 M240 240 H300 M240 180 L270 210 L240 240 L270 270"/>
</g>
${lights}`;
}

/** Hats and head gear, drawn over the head. */
const HATS = {
  hardhat: (p) => `<path d="M80 122 Q80 58 150 56 Q220 58 220 122 Z" fill="${p.hat}" stroke="${INK}" stroke-width="4"/>
<path d="M150 58 V118" stroke="${INK}" stroke-width="3" opacity="0.35"/><path d="M122 64 Q114 90 116 118 M178 64 Q186 90 184 118" stroke="#fff" stroke-width="3" opacity="0.28" fill="none"/>
<rect x="66" y="114" width="168" height="16" rx="8" fill="${p.hat}" stroke="${INK}" stroke-width="4"/>
<path d="M96 76 Q110 64 130 62" stroke="#fff" stroke-width="6" opacity="0.45" fill="none" stroke-linecap="round"/>`,
  cap: (p) => `<path d="M86 118 Q88 66 150 64 Q212 66 214 118 Z" fill="${p.hat}" stroke="${INK}" stroke-width="4"/>
<path d="M200 112 Q244 112 252 124 L204 126 Z" fill="${p.hat}" stroke="${INK}" stroke-width="4"/>
<circle cx="150" cy="66" r="6" fill="${p.accent}" stroke="${INK}" stroke-width="3"/>`,
  shingles: (p) => `<path d="M76 122 L150 54 L224 122 Z" fill="${p.hat}" stroke="${INK}" stroke-width="4" stroke-linejoin="round"/>
<path d="M104 96 H196 M122 80 H178 M90 110 H210" stroke="${INK}" stroke-width="3" opacity="0.5"/>
<path d="M118 96 v14 M150 96 v14 M182 96 v14 M136 80 v16 M164 80 v16" stroke="${INK}" stroke-width="2.5" opacity="0.45"/>`,
  drum: (p) => `<ellipse cx="150" cy="86" rx="62" ry="40" fill="${p.hat}" stroke="${INK}" stroke-width="4"/>
<path d="M100 70 Q150 100 196 66 M94 92 Q150 122 206 90" stroke="${p.accent}" stroke-width="7" fill="none"/>
<ellipse cx="150" cy="58" rx="20" ry="9" fill="${p.bodyDark}" stroke="${INK}" stroke-width="3"/>`,
  welder: () => '',
  none: () => '',
  antenna: (p) => `<path d="M150 98 V60" stroke="${INK}" stroke-width="5"/><circle cx="150" cy="56" r="9" fill="${p.accent}" stroke="${INK}" stroke-width="3"/>
<path d="M150 47 Q150 38 158 34" stroke="${p.accent}" stroke-width="3" fill="none" opacity="0.8"/>`,
};

/** Eyes or visor. */
const FACES = {
  visor: (k, p) => `<rect x="98" y="138" width="104" height="38" rx="17" fill="#0d1118" stroke="${INK}" stroke-width="3"/>
<rect x="108" y="150" width="84" height="12" rx="6" fill="${p.eye}" filter="url(#glow)"/>`,
  eyes: (k, p) => `<rect x="98" y="136" width="104" height="44" rx="20" fill="#0d1118" stroke="${INK}" stroke-width="3"/>
<circle cx="127" cy="158" r="10" fill="${p.eye}" filter="url(#glow)"/><circle cx="173" cy="158" r="10" fill="${p.eye}" filter="url(#glow)"/>
<circle cx="124" cy="155" r="3" fill="#fff" opacity="0.9"/><circle cx="170" cy="155" r="3" fill="#fff" opacity="0.9"/>`,
  monocle: (k, p) => `<rect x="98" y="136" width="104" height="44" rx="20" fill="#0d1118" stroke="${INK}" stroke-width="3"/>
<circle cx="127" cy="158" r="9" fill="${p.eye}" filter="url(#glow)"/>
<circle cx="173" cy="158" r="17" fill="none" stroke="${p.accent}" stroke-width="5"/><circle cx="173" cy="158" r="10" fill="${p.eye}" filter="url(#glow)"/>
<path d="M190 166 Q206 190 196 214" stroke="${p.accent}" stroke-width="3" fill="none"/>`,
  welder: (k, p) => `<rect x="88" y="106" width="124" height="104" rx="26" fill="url(#${k}mask)" stroke="${INK}" stroke-width="4"/>
<rect x="104" y="142" width="92" height="22" rx="6" fill="#071a10" stroke="${INK}" stroke-width="3"/>
<rect x="110" y="148" width="80" height="10" rx="5" fill="${p.eye}" filter="url(#glow)"/>
<path d="M104 182 h92 M112 194 h76" stroke="${INK}" stroke-width="3" opacity="0.5"/>`,
  check: (k, p) => `<rect x="98" y="136" width="104" height="44" rx="20" fill="#0d1118" stroke="${INK}" stroke-width="3"/>
<path d="M114 158 l8 8 l14 -16" stroke="${p.eye}" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow)"/>
<path d="M162 158 l8 8 l14 -16" stroke="${p.eye}" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow)"/>`,
};

/** Something on the chest or shoulder that says the trade. */
const BADGES = {
  vest: (p) => `<path d="M92 300 L104 236 L132 236 L124 300 Z M208 300 L196 236 L168 236 L176 300 Z" fill="${p.accent}" stroke="${INK}" stroke-width="3"/>
<path d="M98 270 L127 270 M202 270 L173 270" stroke="#e8f0f0" stroke-width="7"/>`,
  hook: (p) => `<path d="M236 300 V250 Q236 236 250 236 H262" stroke="${INK}" stroke-width="5" fill="none"/>
<path d="M150 252 v18 q0 12 -12 12 q-12 0 -12 -12" stroke="${p.accent}" stroke-width="7" fill="none" stroke-linecap="round"/>`,
  stripes: (p) => `<clipPath id="${p.k}cl"><rect x="112" y="240" width="76" height="60" rx="8"/></clipPath>
<rect x="112" y="240" width="76" height="60" rx="8" fill="${INK}"/>
<g clip-path="url(#${p.k}cl)">${[0, 1, 2, 3, 4].map((i) => `<path d="M${96 + i * 26} 300 l30 -64 h12 l-30 64 Z" fill="${p.accent}"/>`).join('')}</g>`,
  bolt: (p) => `<circle cx="150" cy="266" r="24" fill="${INK}" stroke="${p.accent}" stroke-width="3"/>
<path d="M154 246 L138 270 H150 L144 288 L162 262 H150 Z" fill="${p.eye}" filter="url(#glow)"/>`,
  wrench: (p) => `<g transform="rotate(-35 150 268)"><rect x="142" y="246" width="16" height="50" rx="7" fill="#d6dde6" stroke="${INK}" stroke-width="3"/>
<path d="M134 250 a18 18 0 1 1 32 0 l-8 -8 h-16 Z" fill="#d6dde6" stroke="${INK}" stroke-width="3"/></g>`,
  mixer: (p) => `<rect x="114" y="242" width="72" height="44" rx="10" fill="${INK}"/>
<path d="M124 274 l12 -18 l12 18 l12 -18 l12 18" stroke="${p.accent}" stroke-width="5" fill="none" stroke-linejoin="round"/>`,
  blueprint: (p) => `<rect x="104" y="240" width="92" height="56" rx="6" fill="#1d4ed8" stroke="${INK}" stroke-width="3"/>
<path d="M112 252 h76 M112 264 h76 M112 276 h76 M124 244 v48 M148 244 v48 M172 244 v48" stroke="#bfdbfe" stroke-width="1.5" opacity="0.6"/>
<path d="M118 288 V256 H150 V272 H182 V288" stroke="#fff" stroke-width="3" fill="none"/>`,
  sparks: (p) => `<circle cx="214" cy="254" r="5" fill="${p.eye}" filter="url(#glow)"/>
${[[0, -26], [18, -18], [26, 0], [18, 18], [-18, -18], [-26, 0]].map(([x, y]) => `<path d="M214 254 l${x} ${y}" stroke="${p.light}" stroke-width="3" stroke-linecap="round" filter="url(#glow)"/>`).join('')}`,
  saw: (p) => `<path d="M100 252 H200 V272 H100 Z" fill="#cbd5e1" stroke="${INK}" stroke-width="3"/>
<path d="M100 272 ${Array.from({ length: 10 }, (_, i) => `l5 8 l5 -8`).join(' ')}" fill="#cbd5e1" stroke="${INK}" stroke-width="2.5"/>
<rect x="196" y="244" width="30" height="36" rx="10" fill="${p.accent}" stroke="${INK}" stroke-width="3"/>`,
  clipboard: (p) => `<rect x="114" y="236" width="72" height="64" rx="6" fill="#f8fafc" stroke="${INK}" stroke-width="3"/>
<rect x="134" y="230" width="32" height="12" rx="4" fill="${p.bodyDark}" stroke="${INK}" stroke-width="3"/>
${[254, 270, 286].map((y) => `<path d="M124 ${y} l5 5 l9 -10" stroke="#16a34a" stroke-width="3.5" fill="none" stroke-linecap="round"/><path d="M146 ${y} h30" stroke="#64748b" stroke-width="3"/>`).join('')}`,
  dollar: (p) => `<rect x="108" y="240" width="84" height="56" rx="10" fill="#0d1118" stroke="${p.accent}" stroke-width="3"/>
<text x="150" y="282" text-anchor="middle" font-family="Arial Black, Arial, sans-serif" font-size="38" font-weight="900" fill="${p.eye}" filter="url(#glow)">$</text>`,
};

function robot(i, p) {
  const k = `r${i}`;
  const pk = { ...p, k };
  const head = {
    box: `<rect x="84" y="100" width="132" height="112" rx="30" fill="url(#${k}body)" stroke="${INK}" stroke-width="4"/>`,
    wide: `<rect x="72" y="108" width="156" height="100" rx="22" fill="url(#${k}body)" stroke="${INK}" stroke-width="4"/>`,
    dome: `<path d="M86 200 V150 Q86 96 150 94 Q214 96 214 150 V200 Q214 214 200 214 H100 Q86 214 86 200 Z" fill="url(#${k}body)" stroke="${INK}" stroke-width="4"/>`,
  }[p.head];
  const defs = [
    lin(`${k}bg`, p.bg1, p.bg2),
    lin(`${k}body`, p.body, p.bodyDark, 0.6, 1),
    lin(`${k}mask`, '#4b5563', '#1f2937', 0.4, 1),
  ].join('');
  const tile = `${site(k, p)}
<path d="M24 300 Q30 238 92 226 H208 Q270 238 276 300 Z" fill="url(#${k}body)" stroke="${INK}" stroke-width="4"/>
<path d="M60 262 Q72 244 92 240 M240 262 Q228 244 208 240" stroke="#fff" stroke-width="4" opacity="0.25" fill="none"/>
<rect x="128" y="200" width="44" height="36" rx="6" fill="${p.bodyDark}" stroke="${INK}" stroke-width="4"/>
<path d="M128 212 h44 M128 224 h44" stroke="${INK}" stroke-width="3" opacity="0.6"/>
${BADGES[p.badge](pk)}
${head}
<circle cx="${p.head === 'wide' ? 72 : 84}" cy="160" r="12" fill="${p.bodyDark}" stroke="${INK}" stroke-width="4"/>
<circle cx="${p.head === 'wide' ? 228 : 216}" cy="160" r="12" fill="${p.bodyDark}" stroke="${INK}" stroke-width="4"/>
<path d="M104 112 Q118 104 136 104" stroke="#fff" stroke-width="6" opacity="0.4" fill="none" stroke-linecap="round"/>
${FACES[p.face](k, p)}
${p.face === 'welder' ? '' : `<path d="M128 194 h44 M134 202 h32" stroke="${INK}" stroke-width="4" stroke-linecap="round" opacity="0.7"/>`}
${HATS[p.hat2 ?? 'none'](p)}`;
  return { defs, tile };
}

const ROBOTS = [
  { name: 'Site Foreman', head: 'box', face: 'visor', hat2: 'hardhat', badge: 'vest', body: '#facc15', bodyDark: '#a16207', hat: '#fde047', accent: '#f97316', eye: '#fbbf24', bg1: '#0b1530', bg2: '#1e293b', line: '#94a3b8', light: '#fbbf24' },
  { name: 'Crane Operator', head: 'wide', face: 'eyes', hat2: 'antenna', badge: 'hook', body: '#fb923c', bodyDark: '#c2410c', hat: '#fb923c', accent: '#fde047', eye: '#38bdf8', bg1: '#13203c', bg2: '#312e81', line: '#a5b4fc', light: '#fde047' },
  { name: 'Excavator Ace', head: 'box', face: 'visor', hat2: 'hardhat', badge: 'stripes', body: '#eab308', bodyDark: '#854d0e', hat: '#1f2937', accent: '#facc15', eye: '#f97316', bg1: '#1c1917', bg2: '#44403c', line: '#d6d3d1', light: '#fb923c' },
  { name: 'Master Electrician', head: 'dome', face: 'eyes', hat2: 'antenna', badge: 'bolt', body: '#3b82f6', bodyDark: '#1e3a8a', hat: '#3b82f6', accent: '#facc15', eye: '#fde047', bg1: '#020617', bg2: '#1e1b4b', line: '#818cf8', light: '#fde047' },
  { name: 'Plumbing Pro', head: 'box', face: 'eyes', hat2: 'cap', badge: 'wrench', body: '#14b8a6', bodyDark: '#115e59', hat: '#0f766e', accent: '#e2e8f0', eye: '#67e8f9', bg1: '#042f2e', bg2: '#134e4a', line: '#5eead4', light: '#67e8f9' },
  { name: 'Roofing Captain', head: 'wide', face: 'visor', hat2: 'shingles', badge: 'vest', body: '#ef4444', bodyDark: '#7f1d1d', hat: '#7c2d12', accent: '#fdba74', eye: '#fca5a5', bg1: '#1f0a0a', bg2: '#3f1d1d', line: '#fca5a5', light: '#fdba74' },
  { name: 'Concrete Mixer', head: 'wide', face: 'eyes', hat2: 'drum', badge: 'mixer', body: '#9ca3af', bodyDark: '#374151', hat: '#d1d5db', accent: '#f97316', eye: '#fb923c', bg1: '#111827', bg2: '#374151', line: '#cbd5e1', light: '#fb923c' },
  { name: 'Blueprint Architect', head: 'dome', face: 'monocle', hat2: 'none', badge: 'blueprint', body: '#cbd5e1', bodyDark: '#334155', hat: '#cbd5e1', accent: '#fbbf24', eye: '#60a5fa', bg1: '#0c1a3d', bg2: '#1e3a8a', line: '#93c5fd', light: '#60a5fa' },
  { name: 'Steel Welder', head: 'box', face: 'welder', hat2: 'none', badge: 'sparks', body: '#64748b', bodyDark: '#1e293b', hat: '#475569', accent: '#f59e0b', eye: '#4ade80', bg1: '#0a0a0a', bg2: '#292524', line: '#a8a29e', light: '#fbbf24' },
  { name: 'Finish Carpenter', head: 'box', face: 'eyes', hat2: 'cap', badge: 'saw', body: '#b45309', bodyDark: '#5c2a0a', hat: '#78350f', accent: '#f59e0b', eye: '#fde68a', bg1: '#1c130b', bg2: '#3b2414', line: '#fcd34d', light: '#fde68a' },
  { name: 'Safety Inspector', head: 'dome', face: 'check', hat2: 'hardhat', badge: 'clipboard', body: '#a3e635', bodyDark: '#3f6212', hat: '#f8fafc', accent: '#facc15', eye: '#4ade80', bg1: '#0b1f12', bg2: '#1a2e05', line: '#bef264', light: '#d9f99d' },
  { name: 'Job Estimator', head: 'wide', face: 'eyes', hat2: 'antenna', badge: 'dollar', body: '#f1f5f9', bodyDark: '#94a3b8', hat: '#f1f5f9', accent: '#eab308', eye: '#facc15', bg1: '#111827', bg2: '#3f3f46', line: '#e4e4e7', light: '#fde047' },
];

// ---------------------------------------------------------------------------------------------------------------
// Tron sports betting
// ---------------------------------------------------------------------------------------------------------------

/** Black space, a neon horizon and a perspective grid floor. */
function grid(c) {
  const rows = [176, 184, 196, 212, 234, 262, 298].map((y) => `<path d="M0 ${y} H300"/>`).join('');
  const cols = [-300, -180, -90, -20, 40, 100, 150, 200, 260, 320, 390, 480, 600].map((x) => `<path d="M150 170 L${x} 300"/>`).join('');
  return `<rect width="300" height="300" fill="#02040b"/>
<circle cx="150" cy="168" r="120" fill="${c}" opacity="0.10" filter="url(#soft)"/>
<g stroke="${c}" stroke-width="1.4" opacity="0.45" fill="none">${rows}${cols}</g>
<path d="M0 170 H300" stroke="${c}" stroke-width="2.5" filter="url(#glow)" opacity="0.9"/>
${[[34, 40], [70, 96], [252, 34], [270, 120], [214, 74], [22, 132]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.4" fill="#fff" opacity="0.7"/>`).join('')}`;
}

/** Sport emblems, glowing, drawn around (0,0) at roughly 40px. */
const EMBLEMS = {
  football: (c) => `<ellipse rx="22" ry="13" fill="none" stroke="${c}" stroke-width="3"/><path d="M-9 0 H9 M-6 -4 v8 M-2 -4 v8 M2 -4 v8 M6 -4 v8 M-22 0 Q0 -8 22 0" stroke="${c}" stroke-width="2.4" fill="none"/>`,
  basketball: (c) => `<circle r="19" fill="none" stroke="${c}" stroke-width="3"/><path d="M-19 0 H19 M0 -19 V19 M-13 -14 Q-2 0 -13 14 M13 -14 Q2 0 13 14" stroke="${c}" stroke-width="2.4" fill="none"/>`,
  baseball: (c) => `<circle r="19" fill="none" stroke="${c}" stroke-width="3"/><path d="M-11 -15 Q-4 0 -11 15 M11 -15 Q4 0 11 15" stroke="${c}" stroke-width="2.4" fill="none"/><path d="M-12 -9 l5 2 M-10 -2 l5 1 M-10 5 l5 -1 M12 -9 l-5 2 M10 -2 l-5 1 M10 5 l-5 -1" stroke="${c}" stroke-width="2"/>`,
  hockey: (c) => `<path d="M-6 -24 L4 12 Q6 18 14 18 H24" stroke="${c}" stroke-width="4" fill="none" stroke-linecap="round"/><ellipse cx="-12" cy="16" rx="10" ry="4" fill="none" stroke="${c}" stroke-width="3"/>`,
  soccer: (c) => `<circle r="19" fill="none" stroke="${c}" stroke-width="3"/><path d="M0 -7 L7 -2 L4 6 H-4 L-7 -2 Z" fill="${c}"/><path d="M0 -7 V-19 M7 -2 L18 -6 M4 6 L11 15 M-4 6 L-11 15 M-7 -2 L-18 -6" stroke="${c}" stroke-width="2.2"/>`,
  boxing: (c) => `<path d="M-14 12 V-6 Q-14 -20 2 -20 Q18 -20 18 -4 Q18 10 6 12 Z" fill="none" stroke="${c}" stroke-width="3"/><path d="M-14 -2 Q-22 -2 -22 6 Q-22 12 -14 12 M-14 12 V20 H8 V12" stroke="${c}" stroke-width="3" fill="none"/>`,
  horse: (c) => `<path d="M-14 16 Q-20 -2 -10 -14 Q0 -22 10 -14 Q20 -2 14 16" stroke="${c}" stroke-width="5" fill="none" stroke-linecap="round"/>${[[-14, 6], [-12, -6], [-4, -14], [4, -14], [12, -6], [14, 6]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.8" fill="#02040b"/>`).join('')}`,
  golf: (c) => `<path d="M-4 22 V-22 L18 -14 L-4 -6" stroke="${c}" stroke-width="3" fill="none" stroke-linejoin="round"/><ellipse cx="-4" cy="22" rx="14" ry="4" fill="none" stroke="${c}" stroke-width="2.5"/><circle cx="12" cy="18" r="4" fill="${c}"/>`,
  tennis: (c) => `<circle r="19" fill="none" stroke="${c}" stroke-width="3"/><path d="M-17 -8 Q0 0 -6 18 M17 8 Q0 0 6 -18" stroke="${c}" stroke-width="2.6" fill="none"/>`,
  dice: (c) => `<rect x="-18" y="-18" width="36" height="36" rx="8" fill="none" stroke="${c}" stroke-width="3"/>${[[-8, -8], [8, 8], [0, 0], [8, -8], [-8, 8]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3.2" fill="${c}"/>`).join('')}`,
  chart: (c) => `<path d="M-22 18 H22 M-22 18 V-20" stroke="${c}" stroke-width="2.5" fill="none"/><path d="M-18 10 L-8 0 L0 6 L16 -14" stroke="${c}" stroke-width="3.5" fill="none" stroke-linejoin="round"/><path d="M8 -15 L17 -15 L17 -6" stroke="${c}" stroke-width="3.5" fill="none"/>`,
  chip: (c) => `<circle r="20" fill="none" stroke="${c}" stroke-width="3"/><circle r="11" fill="none" stroke="${c}" stroke-width="2.4"/>${[0, 60, 120, 180, 240, 300].map((a) => `<rect x="-3" y="-20" width="6" height="7" fill="${c}" transform="rotate(${a})"/>`).join('')}`,
};

/** Helmets: the dark shell and its neon lines. `c` lights the edges, `v` the visor. */
const HELMETS = {
  round: (c, v) => `<path d="M100 150 Q100 84 150 82 Q200 84 200 150 Q200 186 150 192 Q100 186 100 150 Z" fill="url(#tshell)" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M112 142 Q150 128 188 142 L184 158 Q150 148 116 158 Z" fill="${v}" filter="url(#glow)"/>`,
  football: (c, v) => `<path d="M98 152 Q96 82 152 80 Q206 82 204 146 Q204 176 188 184 L120 186 Q98 180 98 152 Z" fill="url(#tshell)" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M152 80 V116" stroke="${c}" stroke-width="4" filter="url(#glow)"/>
<path d="M112 136 H192 L188 150 H116 Z" fill="${v}" filter="url(#glow)"/>
<path d="M118 160 H200 M124 172 H198 M150 156 V184 M176 156 V184" stroke="${c}" stroke-width="2.5" filter="url(#glow)" fill="none"/>`,
  cap: (c, v) => `<path d="M100 150 Q100 92 150 90 Q200 92 200 150 Q200 186 150 192 Q100 186 100 150 Z" fill="url(#tshell)" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M102 118 Q104 76 150 74 Q196 76 198 118 Z" fill="#070b16" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M190 112 Q236 110 244 122 L194 124 Z" fill="#070b16" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M114 146 Q150 136 186 146 L183 158 Q150 150 117 158 Z" fill="${v}" filter="url(#glow)"/>`,
  mask: (c, v) => `<path d="M104 146 Q102 86 150 84 Q198 86 196 146 Q196 184 150 194 Q104 184 104 146 Z" fill="url(#tshell)" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M120 132 L142 140 L140 150 L118 146 Z M180 132 L158 140 L160 150 L182 146 Z" fill="${v}" filter="url(#glow)"/>
${[[132, 166], [150, 170], [168, 166], [140, 180], [160, 180]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2.6" fill="${c}" filter="url(#glow)"/>`).join('')}`,
  jockey: (c, v) => `<path d="M100 152 Q100 88 150 86 Q200 88 200 152 Q200 186 150 192 Q100 186 100 152 Z" fill="url(#tshell)" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M104 126 Q106 80 150 78 Q194 80 196 126 Z" fill="#070b16" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M150 78 V126 M120 84 Q128 104 126 126 M180 84 Q172 104 174 126" stroke="${c}" stroke-width="2" opacity="0.8" fill="none"/>
<rect x="114" y="140" width="72" height="16" rx="8" fill="${v}" filter="url(#glow)"/>`,
  headset: (c, v) => `<path d="M100 150 Q100 84 150 82 Q200 84 200 150 Q200 186 150 192 Q100 186 100 150 Z" fill="url(#tshell)" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M112 142 Q150 128 188 142 L184 158 Q150 148 116 158 Z" fill="${v}" filter="url(#glow)"/>
<path d="M96 150 Q94 70 150 68 Q206 70 204 150" stroke="${c}" stroke-width="4" fill="none" filter="url(#glow)"/>
<rect x="88" y="138" width="16" height="30" rx="6" fill="#070b16" stroke="${c}" stroke-width="2.5"/><rect x="196" y="138" width="16" height="30" rx="6" fill="#070b16" stroke="${c}" stroke-width="2.5"/>
<path d="M98 166 Q104 192 134 186" stroke="${c}" stroke-width="2.5" fill="none" filter="url(#glow)"/><circle cx="136" cy="186" r="3.5" fill="${v}"/>`,
};

function tron(i, p) {
  const { c, v = '#e0faff' } = p;
  const tile = `${grid(c)}
<path d="M30 300 Q34 230 100 214 L128 204 H172 L200 214 Q266 230 270 300 Z" fill="url(#tsuit)" stroke="${c}" stroke-width="2.5" filter="url(#glow)"/>
<path d="M128 204 L150 246 L172 204 M150 246 V300 M70 300 Q76 250 110 232 M230 300 Q224 250 190 232 M44 300 Q52 252 92 228 M256 300 Q248 252 208 228" stroke="${c}" stroke-width="2.6" fill="none" filter="url(#glow)"/>
<rect x="134" y="186" width="32" height="22" rx="4" fill="#070b16" stroke="${c}" stroke-width="2"/>
<g transform="translate(150 270)"><circle r="24" fill="#02040b" stroke="${c}" stroke-width="2"/><g transform="scale(0.78)" filter="url(#glow)">${EMBLEMS[p.emblem](v)}</g></g>
${HELMETS[p.helmet](c, v)}
<path d="M114 106 Q124 94 140 92" stroke="#fff" stroke-width="3" opacity="0.35" fill="none" stroke-linecap="round"/>
<g transform="translate(246 62)" filter="url(#glow)" opacity="0.95">${EMBLEMS[p.emblem](c)}</g>`;
  return { defs: '', tile };
}

const TRON = [
  { name: 'Gridiron Oracle', helmet: 'football', emblem: 'football', c: '#22d3ee' },
  { name: 'Hoops Handicapper', helmet: 'round', emblem: 'basketball', c: '#fb923c', v: '#fff1e0' },
  { name: 'Diamond Odds', helmet: 'cap', emblem: 'baseball', c: '#38bdf8' },
  { name: 'Puck Prophet', helmet: 'mask', emblem: 'hockey', c: '#a5f3fc' },
  { name: 'Pitch Analyst', helmet: 'round', emblem: 'soccer', c: '#4ade80', v: '#ecfdf5' },
  { name: 'Fight Night Bookie', helmet: 'mask', emblem: 'boxing', c: '#f43f5e', v: '#ffe4e6' },
  { name: 'Track Tipster', helmet: 'jockey', emblem: 'horse', c: '#facc15', v: '#fefce8' },
  { name: 'Fairway Reader', helmet: 'cap', emblem: 'golf', c: '#a3e635', v: '#f7fee7' },
  { name: 'Courtside Ace', helmet: 'round', emblem: 'tennis', c: '#e8f948', v: '#fefce8' },
  { name: 'Parlay Architect', helmet: 'round', emblem: 'dice', c: '#e879f9', v: '#fdf4ff' },
  { name: 'Live Line Trader', helmet: 'headset', emblem: 'chart', c: '#2dd4bf' },
  { name: 'Bankroll Sentinel', helmet: 'football', emblem: 'chip', c: '#a78bfa', v: '#f5f3ff' },
];

// ---------------------------------------------------------------------------------------------------------------

const robots = ROBOTS.map((p, i) => robot(i, p));
fs.writeFileSync(path.join(OUT, 'construction-robots.svg'), sheet('Construction robots', robots.map((r) => r.defs).join('\n'), robots.map((r) => r.tile)));

const tronDefs = [lin('tshell', '#1b2236', '#05070d', 0.5, 1), lin('tsuit', '#121a2c', '#03050a', 0, 1)].join('\n');
const trons = TRON.map((p, i) => tron(i, p));
fs.writeFileSync(path.join(OUT, 'tron-betting.svg'), sheet('Tron sports betting', tronDefs, trons.map((t) => t.tile)));

console.log(JSON.stringify({ robots: ROBOTS.map((r) => r.name), tron: TRON.map((t) => t.name) }));
