/** Files added to a message by dropping, pasting or picking, waiting above the message box. */
export interface Attachment {
  id: string;
  name: string;
  size: number;
  /** An address in this page for showing the picture. Only for pictures the browser can draw. */
  preview?: string;
  /** Where it is in the bot's Library. Missing while it is still uploading. */
  path?: string;
}

/** The server's limits (routes-config.ts), checked here first so a big file is refused before it is sent. Some remote boxes take less: there the server says so. */
export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const PICTURES = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i;
export const isPicture = (type: string) => PICTURES.test(type);

/** The files that fit beside the ones already added, and why the others were left out. */
export function pickFiles<F extends { name: string; size: number }>(files: F[], have: number): { take: F[]; note: string | null } {
  const small = files.filter((f) => f.size <= MAX_FILE_BYTES);
  const take = small.slice(0, Math.max(0, MAX_FILES - have));
  const big = files.filter((f) => f.size > MAX_FILE_BYTES);
  const notes = [
    big.length ? `${big.map((f) => f.name).join(', ')} ${big.length === 1 ? 'is' : 'are'} over 25 MB.` : '',
    take.length < small.length ? `You can add up to ${MAX_FILES} files to a message.` : '',
  ].filter(Boolean);
  return { take, note: notes.join(' ') || null };
}

/** Files on the clipboard to add. Copied table cells and rich text also carry a picture of themselves: there the text is meant. */
export function pastedFiles<F>(data: { files: ArrayLike<F>; getData: (type: string) => string }): F[] {
  return data.getData('text/plain') ? [] : Array.from(data.files);
}

/** What was dropped, without folders: those cannot be uploaded. */
export function droppedFiles(data: DataTransfer): { files: File[]; folders: number } {
  const items = Array.from(data.items).filter((i) => i.kind === 'file');
  const files = items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter((f): f is File => !!f);
  return { files, folders: items.filter((i) => i.webkitGetAsEntry?.()?.isDirectory).length };
}

/** The typed text, then where the files are, so the bot can open them. */
export function withFiles(text: string, paths: string[]): string {
  const line = !paths.length ? '' : paths.length === 1 ? `I uploaded a file to your Library: ${paths[0]}` : `I uploaded files to your Library:\n${paths.map((p) => `- ${p}`).join('\n')}`;
  return [text.trim(), line].filter(Boolean).join('\n\n');
}

export const fileKind = (name: string) => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? 'file').toUpperCase();
export const fileSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
