import type { AvatarColor, AvatarShape, Bot, SavedAvatar } from '@shared/types';
import { isPortraitPreset, PORTRAIT_GROUPS, PORTRAIT_SHELVES, PORTRAITS } from '@shared/portraits';
import { palette } from '../lib/colors';
import { Icon } from '../components/Icon';
import { useStore } from '../store';
import { SHAPES, type ShapeDef } from './shapes.gen';

/** Shapes without an exported SVG fall back to the closest silhouette we have. */
const FALLBACK: Partial<Record<AvatarShape, string>> = {
  bean: 'teardrop', squircle: 'square', capsule: 'tablet', cylinder: 'tablet', gem: 'hex', crystal: 'hex',
  shield: 'house', dome: 'house', arch: 'house', leaf: 'teardrop',
};

export function shapeDef(shape: AvatarShape | string): ShapeDef {
  return SHAPES[shape] ?? SHAPES[FALLBACK[shape as AvatarShape] ?? 'blob'] ?? SHAPES.blob;
}

/** Shapes offered in the Create New Bot picker, in the design's order (rows of 5/5/3). */
export const PICKER_SHAPES: AvatarShape[] = ['blob', 'cloud', 'square', 'sparkle', 'clover', 'heart', 'flower', 'teardrop', 'tablet', 'wedge', 'house', 'star', 'hex'];

interface Props {
  shape: AvatarShape | string;
  color: AvatarColor | string;
  /** Slot size in px. The drawing overflows the slot by the design's 1.533x ratio. */
  size: number;
  star?: boolean;
  /** Selected-shape ring (white gap + gray outline following the silhouette). */
  ring?: boolean;
  className?: string;
  title?: string;
}

const OVERDRAW = 55.2 / 36;

export function BotAvatar({ shape, color, size, star, ring, className, title }: Props) {
  const def = shapeDef(shape);
  const draw = size * OVERDRAW;
  const off = (draw - size) / 2;
  const fill = palette(color).fill;
  // Stroke widths in viewBox units: viewBox width maps to `draw` px.
  const vbw = Number(def.viewBox.split(/\s+/)[2]);
  const px = vbw / draw;
  return (
    <span className={`bot-avatar ${className ?? ''}`} style={{ width: size, height: size }} title={title} role="img" aria-label={title}>
      <svg width={draw} height={draw} viewBox={def.viewBox} style={{ position: 'absolute', left: -off, top: -off, overflow: 'visible' }} aria-hidden>
        {ring && <path d={def.outline} fill="#1C1C1C3D" stroke="#1C1C1C3D" strokeWidth={px * 2 * 3.4} strokeLinejoin="round" />}
        {ring && <path d={def.outline} fill="#FFFFFF" stroke="#FFFFFF" strokeWidth={px * 2 * 2.4} strokeLinejoin="round" />}
        <path d={def.outline} fill="#FFFFFF" />
        <path d={def.d} fill={fill} fillRule="evenodd" />
      </svg>
      {star && (
        <span className="bot-avatar__star" style={{ width: size * 0.2667, height: size * 0.2667 }}>
          <Icon name="star" size={size * 0.1333} color="#FFFFFF" />
        </span>
      )}
    </span>
  );
}

export { PORTRAITS };

export function portraitSource(index: number) {
  return `/portraits/${index}.webp`;
}

function PresetPortrait({ index, size, name }: { index: number; size: number; name: string }) {
  let offset = 0;
  for (const group of PORTRAIT_GROUPS) {
    const local = index - offset;
    if (local >= 0 && local < group.names.length) {
      if (!group.image) return <img src={portraitSource(index)} alt={name} width={size} height={size} draggable={false} />;
      const column = local % group.columns;
      const row = Math.floor(local / group.columns);
      return <span className="portrait-tile" role="img" aria-label={name} style={{
        display: 'block', width: size, height: size,
        backgroundImage: `url("/portraits/${group.image}")`,
        backgroundSize: `${group.columns * 100}% auto`,
        backgroundPosition: `${column / (group.columns - 1) * 100}% ${group.rows === 1 ? 50 : row / (group.rows - 1) * 100}%`,
      }} />;
    }
    offset += group.names.length;
  }
  return <img src={portraitSource(0)} alt={name} width={size} height={size} />;
}

type PortraitBot = Pick<Bot, 'avatarShape' | 'avatarColor' | 'name' | 'avatarImage'> & Partial<Pick<Bot, 'id' | 'kind' | 'isPrimary'>>;

export function BotAvatarFor({ bot, size, star, className }: { bot: PortraitBot; size: number; star?: boolean; className?: string }) {
  const roster = useStore((state) => state.bots);
  if (bot.kind === 'team') return <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={size} className={className} title={bot.name} />;
  const index = roster.filter((member) => member.kind !== 'team' && !member.isPrimary)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .findIndex((member) => member.id === bot.id);
  const preset = isPortraitPreset(bot.avatarImage) ? Number(bot.avatarImage.slice(7)) : null;
  const custom = bot.avatarImage?.startsWith('data:image/') ? bot.avatarImage : null;
  const chosen = preset ?? (bot.isPrimary ? 0 : 1 + Math.max(index, 0) % 5);
  return (
    <span className={`bot-avatar bot-portrait ${bot.isPrimary ? 'bot-portrait--chief' : ''} ${className ?? ''}`} style={{ width: size, height: size }} title={bot.name}>
      {custom ? <img src={custom} alt={bot.name} width={size} height={size} draggable={false} /> : <PresetPortrait index={chosen} size={size} name={bot.name} />}
      {star && <span className="bot-avatar__star"><Icon name="star" size={Math.round(size / 7)} color="#FFFFFF" /></span>}
    </span>
  );
}


/**
 * The portrait picker: shelves of twelve (PORTRAIT_SHELVES), then the person's own avatars if any.
 * `onMake` adds the "make your own" tile as the Originals shelf's twelfth place; without it that shelf shows eleven.
 */
export function PortraitPresets({ value, disabled, onSelect, onMake, mine }: {
  value?: string | null; disabled?: boolean; onSelect: (value: string) => void; onMake?: () => void; mine?: SavedAvatar[];
}) {
  return <div className="portrait-collections">
    {mine && mine.length > 0 && <fieldset className="portrait-collection">
      <legend>My avatars</legend>
      <div className="portrait-picker__presets">
        {mine.map((a) => (
          <button key={a.id} type="button" aria-label={a.name} title={a.name} aria-pressed={value === a.image} disabled={disabled} onClick={() => onSelect(a.image)}>
            <img src={a.image} alt={a.name} width={48} height={48} draggable={false} />
          </button>
        ))}
      </div>
    </fieldset>}
    {PORTRAIT_SHELVES.map((shelf) => (
      <fieldset key={shelf.name} className="portrait-collection">
        <legend>{shelf.name}</legend>
        <div className="portrait-picker__presets">
          {shelf.slots.map((id) => {
            const option = `preset:${id}`;
            return <button key={id} type="button" aria-label={PORTRAITS[id]} title={PORTRAITS[id]} aria-pressed={value === option} disabled={disabled} onClick={() => onSelect(option)}>
              <PresetPortrait index={id} size={48} name={PORTRAITS[id]} />
            </button>;
          })}
          {shelf.maker && onMake && (
            <button type="button" className="portrait-maker-tile" aria-label="Make your own avatar" title="Make your own avatar" disabled={disabled} onClick={onMake}>
              <Icon name="plus" size={18} opacity={0.8} />
            </button>
          )}
        </div>
      </fieldset>
    ))}
  </div>;
}
