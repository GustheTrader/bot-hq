import { useStore } from '../store';
import type { Attachment } from './attachments';

/** Changes the files waiting to go with a bot's next message. */
export function setFiles(botId: string, change: (files: Attachment[]) => Attachment[]) {
  const { [botId]: now = [], ...others } = useStore.getState().attachments;
  const next = change(now);
  // Nothing is kept for a bot without files, so an upload that ends after its bot was deleted leaves nothing behind.
  useStore.getState().set({ attachments: next.length ? { ...others, [botId]: next } : others });
}

/** Takes files off a bot's message (all of them without `ids`), and frees their pictures. */
export const dropFiles = (botId: string, ids?: string[]) => setFiles(botId, (now) => now.filter((f) => {
  if (ids && !ids.includes(f.id)) return true;
  if (f.preview) URL.revokeObjectURL(f.preview);
  return false;
}));
