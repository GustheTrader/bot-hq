import { useCallback, useEffect, useState } from 'react';
import { configApi, type CloudflareStatus, type CloudflareTest, type RouterTest } from '../../lib/configApi';

/**
 * Settings > Models: Cloudflare's AI tools. Shows which are on, the last day's use, and a test for each.
 * The key itself is set on the server (docs/CLOUDFLARE.md) and never reaches this page. Only the computer's owner sees it.
 */
export function CloudflareCard() {
  const [s, setS] = useState<CloudflareStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => { setFailed(false); configApi.cloudflare().then((r) => setS(r.status)).catch(() => setFailed(true)); }, []);
  useEffect(() => { load(); }, [load]);

  if (failed) return <Card><div className="cfg-empty cfg-empty--flat">Couldn’t read the Cloudflare tools. <button type="button" className="link-btn link-btn--small" onClick={load}>Try again</button></div></Card>;
  if (!s) return null;
  if (!s.ready) return <Card><div className="cfg-empty cfg-empty--flat">Not set up. With a Cloudflare key on the server, Bots get a backup model, a second page reader, screenshots and drawn avatars.</div></Card>;
  const u = s.usage;
  return (
    <Card>
      <Row on={!!s.model} title="Backup model" sub={s.model ? <>Answers when the free model and its first backup fail: <code className="cfg-code">{s.model}</code></> : 'Off'} test={s.model ? 'model' : undefined} />
      <Row on title="Page reader and screenshots" sub="Opens a page when Firecrawl can’t, and takes screenshots for Bots" test="browser" />
      <Row on title="Drawn avatars" sub="Settings → Avatars → Describe it" test="avatar" />
      <Row
        on={!!u} title="Last 24 hours"
        sub={u ? `${u.more ? 'At least ' : ''}${u.requests.toLocaleString()} model request${u.requests === 1 ? '' : 's'} · ${u.failed.toLocaleString()} failed · ${u.tokens.toLocaleString()} tokens · ${u.cost > 0 && u.cost < 0.01 ? 'under $0.01' : `about $${u.cost.toFixed(2)}`} at list price`
          : s.usageError ?? 'Not counted: no AI Gateway is named on the server'}
      />
    </Card>
  );
}

const Card = ({ children }: { children: React.ReactNode }) => (
  <section className="cfg-section">
    <div className="cfg-section__label">Cloudflare AI</div>
    <div className="cfg-card">{children}</div>
    <div className="cfg-field__hint">Chat text is never kept in Cloudflare’s request log. The free plan has a daily limit; past it these tools stop until the next day.</div>
  </section>
);

function Row({ on, title, sub, test }: { on: boolean; title: string; sub: React.ReactNode; test?: CloudflareTest }) {
  const [t, setT] = useState<RouterTest | 'running' | null>(null);
  const run = async () => {
    setT('running');
    setT(await configApi.testCloudflare(test!).catch((e) => ({ ok: false, detail: (e as Error).message })));
  };
  const broken = !!t && t !== 'running' && !t.ok;
  return (
    <div className="cfg-row">
      <span className={`computer-status-dot is-${on && !broken ? 'on' : 'off'}`} aria-hidden />
      <div className="cfg-row__text">
        <div className="cfg-row__title">{title}</div>
        <div className={`cfg-row__sub${broken ? ' models__error' : ''}`} aria-live="polite">{t === 'running' ? 'Testing…' : t ? `${t.ok ? 'Works' : 'Failed'}: ${t.detail}` : sub}</div>
      </div>
      {test && <button type="button" className="cfg-btn cfg-btn--secondary" aria-label={`Test ${title}`} disabled={t === 'running'} onClick={() => void run()}>Test</button>}
    </div>
  );
}
