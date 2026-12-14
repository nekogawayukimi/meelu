import { useEffect, useState, type FormEvent } from 'react';
import { api, fmtDate } from '../api';
import { useAction, useResource } from '../hooks';
import { useSession } from '../App';

type Method = 'http-01' | 'dns-01';
interface CertInfo {
  names: string[];
  issuer: string;
  source: 'acme' | 'acme-staging' | 'internal' | 'other';
  notBefore: number;
  notAfter: number;
  fingerprint: string;
}
interface CertSettings {
  acme: 'auto' | 'off';
  challenge: 'auto' | Method;
  staging: boolean;
  email: string | null;
}
interface CertStatus {
  current: CertInfo | null;
  plan: { enabled: boolean; blocked?: string; names: { name: string; method: Method | null; reason?: string }[] };
  renewal: string | null;
  renewBeforeDays: number;
  state: { running?: boolean; lastAttempt?: number; lastSuccess?: number; lastError?: string; lastFailure?: number; failures?: number; nextAttempt?: number };
  settings: CertSettings;
  httpPort: number | null;
  mtaSts: 'enforce' | 'testing';
  history: { id: number; names: string[]; source: string; methods: Record<string, Method>; notAfter: number; createdAt: number }[];
}

const SOURCE: Record<CertInfo['source'], string> = {
  acme: "Let's Encrypt",
  'acme-staging': "Let's Encrypt (test, non reconnu)",
  internal: 'CA interne Meelu',
  other: 'Autre autorité',
};
const METHOD: Record<Method, string> = { 'http-01': 'HTTP (port 80)', 'dns-01': 'DNS (Cloudflare)' };

const daysLeft = (t: number) => Math.floor((t - Date.now() / 1000) / 86400);

export function Certificates() {
  const { me } = useSession();
  const s = useResource<CertStatus>('/certificates');
  const act = useAction();
  const [form, setForm] = useState<CertSettings>();
  const [msg, setMsg] = useState<string>();
  const canWrite = me.role === 'admin';

  useEffect(() => {
    if (s.data) setForm(s.data.settings);
  }, [s.data]);

  const renew = async () => {
    setMsg(undefined);
    const r = await act.run(() => api<{ action: string; reason?: string }>('/certificates/renew', { method: 'POST' }));
    if (r) setMsg(r.action === 'issued' ? 'Nouveau certificat installé. Postfix, Dovecot et l’interface l’utilisent déjà.' : (r.reason ?? 'Rien à faire.'));
    await s.reload();
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const r = await act.run(() => api('/certificates/settings', { method: 'PUT', body: { ...form, email: form.email ?? '' } }));
    if (r) {
      setMsg('Réglages enregistrés.');
      await s.reload();
    }
  };

  const d = s.data;
  const cur = d?.current;
  const left = cur ? daysLeft(cur.notAfter) : 0;

  return (
    <>
      <div className="head">
        <div>
          <h1>Certificats</h1>
          <p>Un certificat pour le serveur et pour la politique MTA-STS de chaque domaine, renouvelé {d?.renewBeforeDays ?? 30} jours avant son expiration</p>
        </div>
        {canWrite && (
          <button className="btn p" onClick={renew} disabled={act.busy || !d?.plan.enabled}>
            {act.busy ? 'Demande en cours…' : 'Renouveler maintenant'}
          </button>
        )}
      </div>
      {s.error && <div className="err">{s.error}</div>}
      {act.error && <div className="err">{act.error}</div>}
      {msg && <div className="okmsg">{msg}</div>}

      {d && (
        <div className="grid g2">
          <div className="card">
            <h2>Certificat installé</h2>
            {cur ? (
              <>
                <div className="row">
                  <span>Autorité</span>
                  <span className={`b ${cur.source === 'acme' ? '' : 'w'}`}>{SOURCE[cur.source]}</span>
                </div>
                <div className="row">
                  <span>Expire</span>
                  <span>
                    {fmtDate(cur.notAfter)} <span className={`b ${left < 7 ? 'x' : left < d.renewBeforeDays ? 'w' : 'n'}`}>{left} j</span>
                  </span>
                </div>
                <div className="row">
                  <span>Noms couverts</span>
                  <span className="mono">{cur.names.join(', ')}</span>
                </div>
                <div className="row">
                  <span>MTA-STS</span>
                  <span className={`b ${d.mtaSts === 'enforce' ? '' : 'n'}`}>{d.mtaSts === 'enforce' ? 'enforce' : 'testing'}</span>
                </div>
              </>
            ) : (
              <p className="muted">Aucun certificat trouvé.</p>
            )}
            {d.renewal && <div className="warnbox">À renouveler : {d.renewal}.</div>}
            {cur?.source === 'internal' && !d.plan.enabled && (
              <p className="muted">Les postes doivent faire confiance à la racine /etc/meelu/tls/meelu-root-ca.pem.</p>
            )}
          </div>

          <div className="card">
            <h2>Validation par nom</h2>
            {d.plan.blocked && <div className="warnbox">{d.plan.blocked}</div>}
            {d.plan.names.map((n) => (
              <div className="row" key={n.name}>
                <span className="mono">{n.name}</span>
                {n.method ? <span className="b">{METHOD[n.method]}</span> : <span className="b n" title={n.reason}>non couvert</span>}
              </div>
            ))}
            {d.plan.names.some((n) => !n.method && n.reason) && (
              <p className="muted">
                {d.plan.names
                  .filter((n) => !n.method && n.reason)
                  .map((n) => `${n.name} : ${n.reason}`)
                  .join(' · ')}
              </p>
            )}
            {d.state.running && (
              <div className="warnbox">Tentative en cours depuis le {fmtDate(d.state.lastAttempt ?? null)}. Rechargez la page dans une minute pour voir le résultat.</div>
            )}
            {d.state.lastError && (
              <div className="err">
                {d.state.running ? 'Échec précédent' : 'Dernier échec'} ({fmtDate(d.state.lastFailure ?? d.state.lastAttempt ?? null)}) : {d.state.lastError}
                {!d.state.running && d.state.nextAttempt ? ` Nouvel essai automatique après le ${fmtDate(d.state.nextAttempt)}.` : ''}
              </div>
            )}
          </div>
        </div>
      )}

      {form && (
        <form className="card" onSubmit={save}>
          <h2>Réglages Let's Encrypt</h2>
          <div className="grid g2">
            <div className="f">
              <label htmlFor="acme">Certificats Let's Encrypt</label>
              <select id="acme" className="in" value={form.acme} onChange={(e) => setForm({ ...form, acme: e.target.value as CertSettings['acme'] })} disabled={!canWrite}>
                <option value="auto">Automatiques</option>
                <option value="off">Désactivés (CA interne)</option>
              </select>
            </div>
            <div className="f">
              <label htmlFor="ch">Validation</label>
              <select id="ch" className="in" value={form.challenge} onChange={(e) => setForm({ ...form, challenge: e.target.value as CertSettings['challenge'] })} disabled={!canWrite}>
                <option value="auto">Automatique : DNS si la zone est dans Cloudflare, sinon HTTP</option>
                <option value="dns-01">DNS uniquement (Cloudflare)</option>
                <option value="http-01">HTTP uniquement (port {d?.httpPort ?? 80})</option>
              </select>
            </div>
            <div className="f">
              <label htmlFor="em">Adresse de contact (facultative)</label>
              <input id="em" className="in" type="email" value={form.email ?? ''} onChange={(e) => setForm({ ...form, email: e.target.value })} disabled={!canWrite} />
            </div>
            <div className="f">
              <label>Environnement</label>
              <label className="chk">
                <input type="checkbox" checked={form.staging} onChange={(e) => setForm({ ...form, staging: e.target.checked })} disabled={!canWrite} />
                Serveur de test de Let's Encrypt (certificats non reconnus, pour essayer sans limite)
              </label>
            </div>
          </div>
          {canWrite && (
            <button className="btn g" disabled={act.busy}>
              Enregistrer
            </button>
          )}
        </form>
      )}

      {d && d.history.length > 0 && (
        <div className="card scroll">
          <h2>Historique</h2>
          <table>
            <thead>
              <tr>
                <th>Émis le</th>
                <th>Noms</th>
                <th>Validation</th>
                <th>Expire</th>
              </tr>
            </thead>
            <tbody>
              {d.history.map((h) => (
                <tr key={h.id}>
                  <td className="nw">{fmtDate(h.createdAt)}</td>
                  <td className="mono">{h.names.join(', ')}</td>
                  <td>{[...new Set(Object.values(h.methods))].map((m) => METHOD[m]).join(', ')}</td>
                  <td className="nw">
                    {fmtDate(h.notAfter)} {h.source === 'acme-staging' && <span className="b n">test</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
