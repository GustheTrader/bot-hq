import { useConfigUI } from '../configStore';
import { isEnvFile, MAX_ENV_TEXT } from '@shared/lib/dotenv';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Bot, Toolkit } from '@shared/types';
import { api } from '../lib/api';
import { type Attachment, isPicture, pastedFiles, pickFiles, withFiles } from '../lib/attachments';
import { applyMention, connectApp, isUsable } from '../lib/appMentions';
import { configApi } from '../lib/configApi';
import { isImeKey, isQuoteShortcut, OVERLAYS } from '../lib/keys';
import { dropFiles, setFiles } from '../lib/messageFiles';
import { addQuote, MAX_QUOTES, withQuotes } from '../lib/quotes';
import { displayName, useStore } from '../store';
import { AddToChat, selectedChatText } from './AddToChat';
import { APP_LIST_ID, AppMentionList, appOptionId, useAppMentions } from './AppMentions';
import { Attachments, DropAnywhere } from './Attachments';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { endCall, isCallActive, startCall, useVoice } from '../voice/call';
import { useDictation } from '../voice/dictation';

const drafts = new Map<string, string>();
const setQuotes = (botId: string, change: (quotes: string[]) => string[]) => {
  const { quotes, set } = useStore.getState();
  set({ quotes: { ...quotes, [botId]: change(quotes[botId] ?? []) } });
};

/** Puts text in a bot's message box for the person to finish and send. */
export function prefillMessage(botId: string, text: string) {
  drafts.set(botId, text);
  window.dispatchEvent(new CustomEvent('grokbot:prefill', { detail: botId }));
}

let nextFile = 0;

export function Composer({ bot, running }: { bot: Bot; running: boolean }) {
  const [text, setText] = useState(() => drafts.get(bot.id) ?? '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const setModal = useStore((s) => s.setModal);
  const botId = useRef(bot.id);
  botId.current = bot.id;
  const quotes = useStore((s) => s.quotes[bot.id]) ?? [];
  const files = useStore((s) => s.attachments[bot.id]) ?? [];
  const uploading = files.some((f) => !f.path);
  const [caret, setCaret] = useState(0);
  const pendingCaret = useRef<number | null>(null);
  const mentions = useAppMentions(bot, text, caret);
  const listOpen = mentions.list.length > 0;

  // Per-bot drafts.
  useEffect(() => { setText(drafts.get(bot.id) ?? ''); setCaret(0); setError(null); ref.current?.focus(); }, [bot.id]);
  useEffect(() => { drafts.set(bot.id, text); }, [bot.id, text]);

  useEffect(() => {
    const fill = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== bot.id) return;
      setText(drafts.get(bot.id) ?? '');
      ref.current?.focus();
    };
    window.addEventListener('grokbot:prefill', fill);
    return () => window.removeEventListener('grokbot:prefill', fill);
  }, [bot.id]);

  // Auto-grow.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    // The stylesheet sets the least and the most.
    el.style.height = `${el.scrollHeight}px`;
    el.style.overflowY = el.scrollHeight > el.clientHeight ? 'auto' : 'hidden';
  }, [text]);

  // Put the caret after a picked app, once React has written the new text.
  useLayoutEffect(() => {
    if (pendingCaret.current !== null) { ref.current?.setSelectionRange(pendingCaret.current, pendingCaret.current); pendingCaret.current = null; }
  }, [text, caret]);

  const quote = (picked: string) => {
    const r = addQuote(useStore.getState().quotes[botId.current] ?? [], picked);
    setQuotes(botId.current, () => r.quotes);
    setError(r.full ? `You can add up to ${MAX_QUOTES} quotes to a message.` : null);
    window.getSelection()?.removeAllRanges();
    ref.current?.focus();
  };

  // ⌘L adds the text selected in the chat as a quote. Without any, the key stays the browser's own (its address bar).
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (!isQuoteShortcut(e) || e.defaultPrevented || document.querySelector(OVERLAYS)) return;
      const picked = selectedChatText();
      if (picked) { e.preventDefault(); quote(picked); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const pickApp = (app: Toolkit) => {
    if (!mentions.token) return;
    const next = applyMention(text, mentions.token.start, caret, app.name);
    setText(next.text); setCaret(next.caret);
    pendingCaret.current = next.caret;
    ref.current?.focus();
    if (isUsable(app)) return;
    const target = bot.id;
    setError(null);
    connectApp(app.slug).catch((e) => { if (botId.current === target) setError(`Couldn’t connect ${app.name}: ${(e as Error).message}`); });
  };

  // ⌘I focuses the prompt.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const send = async () => {
    const target = bot.id;
    const t = withQuotes(quotes, withFiles(text, files.flatMap((f) => f.path ?? [])));
    if (!t || sending || uploading) return;
    setSending(true); setError(null);
    try {
      await api.send(target, t);
      // Another bot may be open by now, with its own draft; quotes added since then stay for the next message.
      if (botId.current === target) setText('');
      drafts.delete(target);
      setQuotes(target, (now) => now.filter((q) => !quotes.includes(q)));
      dropFiles(target, files.map((f) => f.id));
    } catch (e) {
      setError((e as Error).message || 'Message failed to send');
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  const stop = () => api.interrupt(bot.id).catch((e) => setError(e.message));
  const fresh = () => api.fresh(bot.id).catch((e) => setError(e.message));

  // Dictation: insert the transcript at the cursor.
  const insertText = (t: string) => {
    const el = ref.current;
    setText((cur) => {
      const start = el && document.activeElement === el ? el.selectionStart : cur.length;
      const end = el && document.activeElement === el ? el.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const pre = before && !/\s$/.test(before) ? ' ' : '';
      const post = after && !/^\s/.test(after) ? ' ' : '';
      requestAnimationFrame(() => { if (el) { const pos = before.length + pre.length + t.length; el.focus(); el.setSelectionRange(pos, pos); } });
      return before + pre + t + post + after;
    });
  };
  const dictation = useDictation(insertText, setError, bot.voiceLanguage);
  const inCall = useVoice((s) => isCallActive(s) && s.botId === bot.id);

  // Files go into the bot's Library (uploads/) at once; the message then says where, so the bot can open them.
  const upload = async (list: FileList | File[] | null, folders = 0) => {
    const all = Array.from(list ?? []);
    if (fileRef.current) fileRef.current.value = '';
    // A .env file is keys: uploaded, it would sit readable in the bot's Library. It goes to Settings → Secrets instead.
    const keys = all.filter((f) => isEnvFile(f.name));
    if (keys.length) {
      if (all.length > 1) { setError('A .env file holds keys, so it can’t be uploaded to a chat. Drop it on its own to save it in Secrets.'); return; }
      if (keys[0].size > MAX_ENV_TEXT) { setError('That .env file is too large for a list of keys.'); return; }
      setError(null);
      try { useConfigUI.getState().openSecretsWith(await keys[0].text()); } catch { setError('Couldn’t read that file.'); }
      return;
    }
    const target = bot.id;
    const { take, note } = pickFiles(all, useStore.getState().attachments[target]?.length ?? 0);
    setError(note ?? (folders ? 'Folders can’t be added. Drop the files inside instead.' : null));
    if (!take.length) return;
    const added: Attachment[] = take.map((f) => ({ id: `file-${nextFile++}`, name: f.name, size: f.size, preview: isPicture(f.type) ? URL.createObjectURL(f) : undefined }));
    const ids = added.map((f) => f.id);
    setFiles(target, (now) => [...now, ...added]);
    ref.current?.focus();
    try {
      const { saved } = await configApi.uploadFiles(target, take);
      setFiles(target, (now) => now.map((f) => (ids.includes(f.id) ? { ...f, path: saved[ids.indexOf(f.id)] } : f)));
    } catch (e) {
      // The files saved before the one that failed stay on the message.
      const saved = (e as { saved?: string[] }).saved ?? [];
      setFiles(target, (now) => now.map((f) => (ids.includes(f.id) ? { ...f, path: saved[ids.indexOf(f.id)] } : f)));
      dropFiles(target, ids.slice(saved.length));
      if (botId.current === target) setError(`Upload failed: ${(e as Error).message}`);
    }
  };

  const hasText = text.trim().length > 0 || quotes.length > 0 || files.length > 0;
  const multiline = text.includes('\n') || (ref.current?.scrollHeight ?? 0) > 30;

  return (
    <div className="composer-area">
      {error && <div className="composer__error">{error} <button type="button" className="link-btn" onClick={() => setError(null)}>Dismiss</button></div>}
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => void upload(e.target.files)} aria-label="Upload files" />
      <AddToChat key={bot.id} onAdd={quote} />
      {quotes.length > 0 && (
        <div className="composer__quotes" role="list" aria-label="Quotes to send">
          {quotes.map((q) => (
            <span key={q} className="quote-chip" role="listitem" title={q}>
              <span className="quote-chip__text">{q}</span>
              <button type="button" onClick={() => { setQuotes(bot.id, (now) => now.filter((x) => x !== q)); ref.current?.focus(); }} aria-label={`Remove quote: ${q.slice(0, 60)}`} title="Remove">
                <Icon name="close" size={10} opacity={0.66} />
              </button>
            </span>
          ))}
        </div>
      )}
      {files.length > 0 && <Attachments files={files} onRemove={(id) => { dropFiles(bot.id, [id]); ref.current?.focus(); }} />}
      <DropAnywhere to={displayName(bot)} onDrop={(dropped, folders) => void upload(dropped, folders)} />
      <div className={`composer${multiline ? ' is-multiline' : ''}`}>
        {listOpen && <AppMentionList list={mentions.list} active={mentions.active} onHover={mentions.setActive} onPick={pickApp} />}
        <div className="composer__left">
          <span className="composer__plus-anchor">
            <button type="button" className="composer__btn" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
              <Icon name="composer_plus" opacity={0.56} />
            </button>
            {menu && (
              <Menu
                placement="above"
                onClose={() => setMenu(false)}
                items={[
                  { label: 'Upload files', hint: 'Or drop or paste them: up to 10, 25 MB each', onSelect: () => { setMenu(false); fileRef.current?.click(); } },
                  { label: 'New conversation', onSelect: fresh },
                  { label: 'Connect apps', onSelect: () => setModal('apps') },
                ]}
              />
            )}
          </span>
          <textarea
            ref={ref}
            className="composer__input"
            rows={1}
            value={text}
            placeholder={`Message ${displayName(bot)}`}
            onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart); }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onPaste={(e) => { const pasted = pastedFiles(e.clipboardData); if (pasted.length) { e.preventDefault(); void upload(pasted); } }}
            onBlur={() => setCaret(0) /* closes the app list */}
            onKeyDown={(e) => {
              if (isImeKey(e.nativeEvent)) return;
              if (listOpen) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); mentions.move(e.key === 'ArrowDown' ? 1 : -1); return; }
                if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) { e.preventDefault(); pickApp(mentions.list[mentions.active]); return; }
                if (e.key === 'Escape') { e.preventDefault(); mentions.close(); return; }
              }
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
            }}
            aria-label={`Message ${bot.name}`}
            aria-autocomplete="list"
            aria-controls={listOpen ? APP_LIST_ID : undefined}
            aria-activedescendant={listOpen ? appOptionId(mentions.list[mentions.active]) : undefined}
          />
        </div>
        <div className="composer__right">
          <button
            type="button"
            className={`composer__btn${dictation.state === 'recording' ? ' is-recording' : dictation.state === 'transcribing' ? ' is-transcribing' : ''}`}
            aria-label={dictation.state === 'recording' ? 'Stop dictation' : 'Dictate'}
            aria-pressed={dictation.state === 'recording'}
            title={dictation.state === 'recording' ? 'Release or click to stop · Esc cancels' : dictation.state === 'transcribing' ? 'Transcribing…' : 'Hold to dictate, or click to start'}
            disabled={dictation.state === 'transcribing'}
            onPointerDown={dictation.onPointerDown}
            onPointerUp={dictation.onPointerUp}
            onKeyDown={dictation.onKeyDown}
            onContextMenu={(e) => e.preventDefault()}
          >
            <Icon name="mic" opacity={0.56} />
          </button>
          {inCall && !hasText ? (
            <button type="button" className="composer__cta is-in-call" onClick={endCall} aria-label="End voice call" title="End voice call">
              <Icon name="voice_a" size={16} />
            </button>
          ) : running && !hasText ? (
            <button type="button" className="composer__cta" onClick={stop} aria-label="Stop" title="Stop">
              <Icon name="stop" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="composer__cta"
              onClick={hasText ? send : () => startCall(bot.id)}
              disabled={hasText && (sending || uploading)}
              aria-label={hasText ? 'Send' : `Start voice chat with ${bot.name}`}
              title={hasText ? (uploading ? 'Uploading…' : 'Send (Enter)') : 'Start voice chat'}
            >
              <Icon name={hasText ? 'arrow_up' : 'voice_a'} size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
