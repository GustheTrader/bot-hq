import { createContext, useCallback, useContext, useState } from 'react';
import { Icon } from './Icon';
import { Modal } from './modals/Modal';

/** True inside a link: a press on a picture there follows the link instead of enlarging the picture. */
export const InLink = createContext(false);

/** A picture in the chat. Press it to see it as large as the window allows, with its description underneath. */
export function Picture({ src, alt, title, className }: { src?: string; alt?: string; title?: string; className?: string }) {
  const inLink = useContext(InLink);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const caption = alt || title;
  const img = <img className={className} src={src} alt={alt ?? ''} title={title} />;
  if (inLink || !src) return img;
  return (
    <>
      {/* Safari does not focus a pressed button, and the dialog hands focus back to whatever had it. */}
      <button type="button" className="picture" onClick={(e) => { e.currentTarget.focus(); setOpen(true); }} aria-haspopup="dialog" aria-label={caption ? `Enlarge picture: ${caption}` : 'Enlarge picture'}>{img}</button>
      {open && (
        <Modal onClose={close} className="picture-modal" label={caption || 'Picture'}>
          <button type="button" className="modal__close picture-modal__close" onClick={close} aria-label="Close"><Icon name="close" size={14} /></button>
          <img src={src} alt={alt ?? ''} />
          {caption && <div className="picture-modal__caption">{caption}</div>}
        </Modal>
      )}
    </>
  );
}
