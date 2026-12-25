import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { copyText } from '../lib/share';
import { Icon } from './Icon';
import { InLink, Picture } from './Picture';

/** A link to a file on the bots' computer (an absolute path, or file://), rather than a web page. */
export const isComputerPath = (href: string | undefined): href is string =>
  !!href && (href.startsWith('file://') || (href.startsWith('/') && !href.startsWith('//') && !href.startsWith('/api/')));

/** A file link: opens on the bot's computer, says so while it does, and shows why if it cannot. */
function FileLink({ href, children, onOpen }: { href: string; children: ReactNode; onOpen: (path: string) => void | Promise<void> }) {
  const [state, setState] = useState<'idle' | 'opening' | 'error'>('idle');
  const [why, setWhy] = useState('');
  const click = async (e: React.MouseEvent) => {
    e.preventDefault();
    if (state === 'opening') return;
    setState('opening');
    try { await onOpen(href); setState('idle'); }
    catch (err) { setWhy(err instanceof Error ? err.message : 'Could not open it'); setState('error'); }
  };
  return (
    <>
      <a href={href} className={`md-file-link is-${state}`} title={`Open ${href} on the bot's computer`} onClick={click}><InLink.Provider value>{children}</InLink.Provider></a>
      {state === 'opening' && <span className="md-file-note"> opening on the computer…</span>}
      {state === 'error' && <span className="md-file-note is-error" role="alert"> {why}</span>}
    </>
  );
}

const table: Components['table'] = ({ node: _n, ...props }) => <div className="md-table"><table {...props} /></div>;

/** The language named on a code fence and the code itself, without the newline markdown adds at the end. */
export function codeBlock(pre: ExtraProps['node']): { language: string | null; code: string } {
  const el = pre?.children.find((c) => c.type === 'element' && c.tagName === 'code');
  if (el?.type !== 'element') return { language: null, code: '' };
  const names = el.properties.className;
  const named = Array.isArray(names) ? names.map(String).find((n) => n.startsWith('language-')) : undefined;
  return {
    // Fences also carry extras after the language, as in ```ts:src/app.ts or ```js{1,3}.
    language: named?.slice('language-'.length).split(/[:{,]/)[0] || null,
    code: el.children.map((c) => (c.type === 'text' ? c.value : '')).join('').replace(/\n$/, ''),
  };
}

/** A code block under a small header: its language, a line-wrap switch and Copy. */
const CodeBlock: Components['pre'] = ({ node, children }) => {
  const { language, code } = codeBlock(node);
  const [wrap, setWrap] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = async () => {
    const ok = await copyText(code);
    if (timer.current) clearTimeout(timer.current);
    setNote(ok ? 'Copied' : 'Couldn’t copy');
    timer.current = setTimeout(() => setNote(null), 1800);
  };
  return (
    <div className={`md-code${wrap ? ' is-wrapped' : ''}`}>
      <div className="md-code__head">
        <span className="md-code__lang">{language}</span>
        <button type="button" className="md-code__btn" onClick={() => setWrap(!wrap)} aria-pressed={wrap}>Wrap lines</button>
        <button type="button" className="md-code__btn" onClick={copy} aria-label="Copy code">
          <Icon name={note === 'Copied' ? 'check' : 'copy'} size={12} opacity={0.6} />
          <span role="status">{note ?? 'Copy'}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
};

const img: Components['img'] = ({ src, alt, title }) => <Picture src={src} alt={alt} title={title} />;

/**
 * Assistant message markdown: paragraphs, lists, blockquotes, inline code, code blocks (screen 02), tables, pictures.
 * Links to files on the computer go to `onOpenPath` (shown on the bot's own screen) instead of a dead browser tab.
 */
export const Markdown = memo(function Markdown({ text, onOpenPath }: { text: string; onOpenPath?: (path: string) => void | Promise<void> }) {
  const components = useMemo<Components>(() => ({
    a: ({ node: _n, href, children, ...props }) => (isComputerPath(href) && onOpenPath
      ? <FileLink href={href} onOpen={onOpenPath}>{children}</FileLink>
      : <a {...props} href={href} target="_blank" rel="noreferrer noopener"><InLink.Provider value>{children}</InLink.Provider></a>),
    table,
    pre: CodeBlock,
    img,
  }), [onOpenPath]);
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{text}</ReactMarkdown>
    </div>
  );
});
