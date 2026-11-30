import { Link } from 'react-router-dom';
import { useResource } from '../hooks';
import { useSession } from '../App';

interface Status {
  counts: { domains: number; mailboxes: number; aliases: number; apiKeys: number };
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
