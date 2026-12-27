import { useMemo, useState, type ReactNode } from 'react';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { botVars } from '../lib/colors';
import { displayName, sortedRows, useSelectedBot, useStore } from '../store';
import { useConfigUI } from '../configStore';
import { Composer } from './Composer';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { canShareNatively, copyText, downloadText, shareNatively } from '../lib/share';
import { Transcript } from './Transcript';
import { VoiceCallBar } from './VoiceCallBar';
import { OpenCodeModal } from './modals/OpenCodeModal';

/** `empty` replaces the welcome shown before the first message; `side` replaces the details button (a page with a panel of its own). */
export function ChatView({ empty, side }: { empty?: ReactNode; side?: ReactNode } = {}) {
  const bot = useSelectedBot();
  const transcript = useStore((s) => (bot ? s.transcripts[bot.id] : undefined));
  const live = useStore((s) => (bot ? s.live[bot.id] : undefined));
  const detailsOpen = useStore((s) => s.detailsOpen);
  const set = useStore((s) => s.set);
  const [menu, setMenu] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [shareMenu, setShareMenu] = useState(false);
  const [openCodeBot, setOpenCodeBot] = useState<NonNullable<typeof bot> | null>(null);
  const rows = useMemo(() => sortedRows(transcript), [transcript]);

  if (!bot) {
    return (
      <main className="chat chat--empty">
        <div className="empty-chat"><div className="empty-chat__sub">No Bot selected.</div></div>
      </main>
    );
  }

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(null), 2000); };

  return (
    <main className="chat" style={botVars(bot.avatarColor)}>
      <Transcript bot={bot} rows={rows} live={live} loaded={!!transcript?.loaded} empty={empty} />
      <VoiceCallBar />
      <Composer bot={bot} running={!!live?.isRunning} />
      <header className="chat__header">
        <span className="chat__pill-anchor">
          <button type="button" className="chat__pill" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu}>
            <BotAvatarFor bot={bot} size={bot.kind === 'team' ? 24 : 38} />
            <span className="chat__pill-name">{displayName(bot)}</span>
          </button>
          {menu && (
            <Menu
              align="center"
              onClose={() => setMenu(false)}
              items={[
                ...(side ? [] : [{ label: detailsOpen ? 'Hide details' : 'Show details', hint: '⇧⌘,', onSelect: () => set({ detailsOpen: !detailsOpen }) }]),
                { label: 'Open computer', onSelect: () => set({ viewerOpen: true, viewerMode: 'watch', viewerHint: null }) },
                ...(bot.kind === 'team' ? [] : [{ label: 'OpenCode terminal', onSelect: () => setOpenCodeBot(bot) }]),
                { label: 'New conversation', onSelect: () => api.fresh(bot.id).then(() => flash('Started a new conversation')).catch((e) => flash(e.message)) },
                { label: 'Bot settings', onSelect: () => useConfigUI.getState().openBotSettings(bot.id) },
              ]}
            />
          )}
        </span>
        <div className="chat__header-right">
          {side ?? (!detailsOpen && (
            <button type="button" className="icon-btn icon-btn--bordered" onClick={() => set({ detailsOpen: true })} aria-label="Show details" title="Show details">
              <Icon name="sidebar" opacity={0.66} style={{ transform: 'scaleX(-1)' }} />
            </button>
          ))}
          <span className="share-anchor">
            <button type="button" className="share-btn" onClick={() => setShareMenu(!shareMenu)} aria-expanded={shareMenu}>Share</button>
            {shareMenu && (() => {
              const name = `${bot.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-chat.md`;
              // The screen holds only the newest rows, so older pages are fetched first and the whole chat goes out.
              const withText = (act: (text: string) => void | Promise<void>) => () => {
                setShareMenu(false);
                void wholeConversation(bot.id, rows)
                  .then((all) => { const text = conversationText(all, displayName(bot)); return text ? act(text) : flash('Nothing to share yet'); })
                  .catch((e) => flash(`Couldn’t load the conversation: ${(e as Error).message}`));
              };
              return (
                <Menu
                  align="right"
                  ignoreAnchor
                  onClose={() => setShareMenu(false)}
                  items={[
                    { label: 'Copy conversation', onSelect: withText(async (text) => flash((await copyText(text)) ? 'Conversation copied' : 'Couldn’t copy')) },
                    { label: 'Download as Markdown', onSelect: withText((text) => downloadText(text, name)) },
                    ...(canShareNatively() ? [{ label: 'Share…', hint: 'Mail, messages, other apps', onSelect: withText(async (text) => { if ((await shareNatively(`Chat with ${bot.name}`, text)) === 'failed') flash('Couldn’t share'); }) }] : []),
                  ]}
                />
              );
            })()}
          </span>
        </div>
      </header>
      {toast && <div className="toast" role="status">{toast}</div>}
      {openCodeBot && <OpenCodeModal key={openCodeBot.id} bot={openCodeBot} onClose={() => setOpenCodeBot(null)} />}
    </main>
  );
}

/** Every row of the current conversation: the loaded ones plus older pages, oldest first (up to 20,000 rows). */
async function wholeConversation(botId: string, loaded: import('@shared/types').Row[]): Promise<import('@shared/types').Row[]> {
  const bySeq = new Map(loaded.map((r) => [r.seq, r]));
  let before = loaded.length ? loaded[0]!.seq : Number.MAX_SAFE_INTEGER;
  for (let page = 0; page < 40 && before > 1; page++) {
    const { rows } = await api.rowsBefore(botId, before);
    if (!rows.length) break;
    for (const r of rows) if (!bySeq.has(r.seq)) bySeq.set(r.seq, r);
    before = Math.min(...rows.map((r) => r.seq));
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** The conversation as Markdown: who said what, messages only (steps and cards left out). */
export function conversationText(rows: import('@shared/types').Row[], botName: string): string {
  const parts: string[] = [];
  for (const r of rows) {
    const b = r.body as any;
    if (b.type !== 'message' || !b.text || b.streaming) continue;
    const who = b.role === 'user' ? (b.from?.name ?? b.author ?? 'Me') : (b.from?.name ?? botName);
    parts.push(`**${who}** (${new Date(r.createdAt).toLocaleString()}):\n\n${b.text}`);
  }
  return parts.length ? `# Chat with ${botName}\n\n${parts.join('\n\n---\n\n')}\n` : '';
}
