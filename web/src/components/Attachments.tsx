import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type Attachment, droppedFiles, fileKind, fileSize } from '../lib/attachments';
import { OVERLAYS } from '../lib/keys';
import { Icon } from './Icon';
import { Picture } from './Picture';

/** The files added to a message: pictures as pictures (press one to enlarge it), other files as a card. */
export function Attachments({ files, onRemove }: { files: Attachment[]; onRemove: (id: string) => void }) {
  return (
    <div className="attachments" role="list" aria-label="Files to send">
      {files.map((f) => (
        <div key={f.id} className={`attachment${f.preview ? ' is-picture' : ''}`} role="listitem" title={f.name} aria-busy={!f.path}>
          {f.preview ? <Picture src={f.preview} alt={f.name} /> : (
            <>
              <span className="attachment__kind">{fileKind(f.name)}</span>
              <span className="attachment__name">{f.name}</span>
              <span className="attachment__size">{fileSize(f.size)}</span>
            </>
          )}
          {!f.path && <span className="attachment__busy" role="status">Uploading…</span>}
          <button type="button" className="attachment__remove" onClick={() => onRemove(f.id)} aria-label={`Remove ${f.name} from the message`} title="Remove from the message (it stays in the Library)">
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Files over the chat. Over an open dialog they are refused, or the browser would leave the page to open them; a file field still takes its own. */
function overChat(e: DragEvent): boolean {
  // Already taken by a drop area of its own, such as the one in Settings → Secrets.
  if (e.defaultPrevented) return false;
  if (!e.dataTransfer?.types.includes('Files')) return false;
  if ((e.target as Element | null)?.closest?.('input[type="file"]')) return false;
  e.preventDefault();
  const chat = !document.querySelector(OVERLAYS);
  e.dataTransfer.dropEffect = chat ? 'copy' : 'none';
  return chat;
}

/** Takes files dropped anywhere in the window, and says so while they are held over it. */
export function DropAnywhere({ to, onDrop }: { to: string; onDrop: (files: File[], folders: number) => void }) {
  const [over, setOver] = useState(false);
  const drop = useRef(onDrop);
  drop.current = onDrop;
  useEffect(() => {
    const move = (e: DragEvent) => { if (overChat(e)) setOver(true); };
    // Moving between elements also counts as leaving; only leaving the window names no element.
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setOver(false); };
    const done = (e: DragEvent) => {
      setOver(false);
      if (!overChat(e)) return;
      const got = droppedFiles(e.dataTransfer!);
      drop.current(got.files, got.folders);
    };
    const end = () => setOver(false);
    window.addEventListener('dragover', move);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', done);
    window.addEventListener('dragend', end);
    return () => {
      window.removeEventListener('dragover', move);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', done);
      window.removeEventListener('dragend', end);
    };
  }, []);
  return over ? createPortal(
    <div className="drop-anywhere" role="status"><span>Drop to add to your message to {to}</span></div>,
    document.body,
  ) : null;
}
