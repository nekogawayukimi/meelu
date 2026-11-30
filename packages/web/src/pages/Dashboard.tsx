import { Link } from 'react-router-dom';
import { useAction, useResource } from '../hooks';
import { api, fmtDate } from '../api';
import { useSession } from '../App';

interface Status {
  counts: { domains: number; mailboxes: number; aliases: number; lists: number; apiKeys: number };
  services: Record<string, string> | null;
  agentError?: string;
}

export function Dashboard() {
  const { hostname, me } = useSession();
  const { data, error } = useResource<Status>('/system/status');
  return (
    <>
      <div className="head">
        <div>
          <h1>Tableau de bord</h1>
          <p>{hostname}</p>
        </div>
      </div>
      {error && <div className="err">{error}</div>}
      {!me.totpEnabled && (
        <div className="warnbox">
          La double authentification n'est pas activée sur votre compte. <Link to="/securite">L'activer maintenant</Link>
        </div>
      )}
      <Supervision />
      {data && (
        <>
          <div className="card">
            <h2>Services</h2>
            {data.services ? (
              <div className="inline">
                {Object.entries(data.services).map(([s, st]) => (
                  <span key={s} className={`b ${st === 'active' ? '' : st === 'inactive' ? 'n' : 'x'}`}>
                    {s} : {st}
                  </span>
                ))}
              </div>
            ) : (
              <div className="err">État indisponible : {data.agentError}</div>
            )}
          </div>
          <div className="grid g4">
            {(
              [
                ['Domaines', data.counts.domains, '/domaines'],
                ['Boîtes', data.counts.mailboxes, '/boites'],
                ['Alias', data.counts.aliases, '/boites'],
                ['Listes', data.counts.lists, '/listes'],
                ['Clés API actives', data.counts.apiKeys, '/cles-api'],
              ] as const
            ).map(([l, v, to]) => (
              <Link key={l} to={to} className="card kpi" style={{ textDecoration: 'none' }}>
                <div className="l">{l}</div>
                <div className="v">{v}</div>
              </Link>
            ))}
          </div>
        </>
      )}
    </>
  );
}

interface QueueItem {
  queue: string;
  id: string;
  arrival: number;
  sender: string;
  recipients: { address: string; delay_reason?: string }[];
}
interface Blacklist {
  ip: string;
  list: string;
  status: 'clean' | 'listed' | 'unknown';
  detail?: string;
}

function Supervision() {
  const { me } = useSession();
  const queue = useResource<QueueItem[]>('/system/queue');
  const spam = useResource<{ scanned: number; actions: Record<string, number> }>('/system/spam');
  const health = useResource<{ certificate: { source: string; notAfter: number } | null }>('/system/health');
  const bl = useResource<Blacklist[]>('/system/blacklists');
  const act = useAction();
  const cert = health.data?.certificate;
  const days = cert ? Math.floor((cert.notAfter - Date.now() / 1000) / 86400) : null;
  const listed = bl.data?.filter((b) => b.status === 'listed') ?? [];
  const deferred = queue.data?.filter((q) => q.queue === 'deferred') ?? [];
  const rejected = spam.data ? (spam.data.actions.reject ?? 0) + (spam.data.actions['add header'] ?? 0) + (spam.data.actions['rewrite subject'] ?? 0) : null;

  return (
    <>
      {listed.length > 0 && (
        <div className="err">
          Le serveur est sur une liste noire : {listed.map((b) => `${b.ip} sur ${b.list}`).join(', ')}. Les messages envoyés risquent d'être refusés.
        </div>
      )}
      {days !== null && days < 14 && <div className="err">Le certificat expire dans {days} jour(s) : voir la page Certificats.</div>}
      <div className="grid g4">
        <div className="card kpi">
          <div className="l">File d'attente</div>
          <div className="v">{queue.data ? queue.data.length : '—'}</div>
          <div className="muted">{deferred.length} en échec temporaire</div>
        </div>
        <div className="card kpi">
          <div className="l">Messages analysés</div>
          <div className="v">{spam.data ? spam.data.scanned.toLocaleString('fr-FR') : '—'}</div>
          <div className="muted">{rejected !== null ? `${rejected.toLocaleString('fr-FR')} spam` : 'Rspamd indisponible'}</div>
        </div>
        <div className="card kpi">
          <div className="l">Listes noires</div>
          <div className="v">{bl.data ? (listed.length ? `${listed.length} !` : 'Aucune') : '—'}</div>
          <div className="muted">{bl.data ? `${bl.data.filter((b) => b.status === 'unknown').length} vérification(s) impossible(s)` : ''}</div>
        </div>
        <Link to="/certificats" className="card kpi" style={{ textDecoration: 'none' }}>
          <div className="l">Certificat</div>
          <div className="v">{days !== null ? `${days} j` : '—'}</div>
          <div className="muted">{cert ? (cert.source === 'acme' ? "Let's Encrypt" : cert.source === 'internal' ? 'CA interne' : cert.source) : ''}</div>
        </Link>
      </div>
      {deferred.length > 0 && (
        <div className="card">
          <div className="row">
            <h2>Messages en attente</h2>
            {me.role === 'admin' && (
              <button className="btn s g" disabled={act.busy} onClick={() => void act.run(async () => (await api('/system/queue/flush', { method: 'POST' }), await queue.reload()))}>
                Réessayer maintenant
              </button>
            )}
          </div>
          {act.error && <div className="err">{act.error}</div>}
          {deferred.slice(0, 20).map((q) => (
            <div className="row" key={q.id}>
              <div>
                <span className="mono">{q.recipients.map((r) => r.address).join(', ')}</span>
                <div className="muted">
                  de {q.sender || '<>'} · {fmtDate(q.arrival)} · {q.recipients[0]?.delay_reason ?? ''}
                </div>
              </div>
              {me.role === 'admin' && (
                <button
                  className="btn s g"
                  onClick={() => confirm('Supprimer ce message de la file ?') && void act.run(async () => (await api(`/system/queue/${q.id}`, { method: 'DELETE' }), await queue.reload()))}
                >
                  Supprimer
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
