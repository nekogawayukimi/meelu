import { useState, type FormEvent } from 'react';
import { api, fmtDate, type ApiKey } from '../api';
import { useAction, useResource } from '../hooks';

export function ApiKeys() {
  const { data, error, reload } = useResource<{ scopes: string[]; keys: ApiKey[] }>('/api-keys');
  const act = useAction();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['mailboxes:read', 'mailboxes:write']);
  const [ips, setIps] = useState('');
  const [days, setDays] = useState<number | null>(365);
  const [newKey, setNewKey] = useState<string>();

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const allowedIps = ips.split(/[\s,;]+/).filter(Boolean);
    const r = await act.run(() => api<{ key: string }>('/api-keys', { method: 'POST', body: { name, scopes, allowedIps, expiresInDays: days } }));
    if (r) {
      setNewKey(r.key);
      setName('');
      await reload();
    }
  };
  const revoke = (k: ApiKey) => {
    if (!confirm(`Révoquer la clé « ${k.name} » ? Les applications qui l'utilisent perdront l'accès immédiatement.`)) return;
    void act.run(async () => (await api(`/api-keys/${k.id}`, { method: 'DELETE' }), await reload()));
  };
  const toggle = (s: string) => setScopes((v) => (v.includes(s) ? v.filter((x) => x !== s) : [...v, s]));

  return (
    <>
      <div className="head">
        <div>
          <h1>Clés API</h1>
          <p>Chaque clé a une portée, une liste d'IP et une date d'expiration. Elle n'est affichée qu'une fois.</p>
        </div>
      </div>
      {(error || act.error) && <div className="err">{error ?? act.error}</div>}
      {newKey && (
        <div className="card">
          <h2>Clé créée</h2>
          <p>Copiez-la maintenant : Meelu n'en garde que l'empreinte et ne pourra plus l'afficher.</p>
          <div className="key">{newKey}</div>
          <div className="inline" style={{ marginTop: 12 }}>
            <button className="btn g" onClick={() => void navigator.clipboard?.writeText(newKey).catch(() => undefined)}>
              Copier
            </button>
            <button className="btn p" onClick={() => setNewKey(undefined)}>
              J'ai copié la clé
            </button>
          </div>
        </div>
      )}
      <form className="card" onSubmit={create}>
        <h2>Nouvelle clé</h2>
        <div className="grid g2">
          <div>
            <div className="f">
              <label htmlFor="kn">Nom</label>
              <input id="kn" className="in" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
            <div className="f">
              <label htmlFor="ki">IP autorisées</label>
              <input id="ki" className="in mono" placeholder="203.0.113.40, 198.51.100.0/28" value={ips} onChange={(e) => setIps(e.target.value)} />
              <small>Vide : toutes les adresses (déconseillé).</small>
            </div>
            <div className="f">
              <label htmlFor="ke">Expiration</label>
              <select id="ke" className="in" value={days ?? ''} onChange={(e) => setDays(e.target.value ? Number(e.target.value) : null)}>
                <option value={90}>90 jours</option>
                <option value={365}>1 an</option>
                <option value="">Jamais (déconseillé)</option>
              </select>
            </div>
          </div>
          <div className="f">
            <label>Portées</label>
            {data?.scopes.map((s) => (
              <label className="chk mono" key={s}>
                <input type="checkbox" checked={scopes.includes(s)} onChange={() => toggle(s)} /> {s}
              </label>
            ))}
          </div>
        </div>
        <button className="btn p" disabled={act.busy || !scopes.length}>
          Créer la clé
        </button>
      </form>
      <div className="card scroll">
        <table>
          <thead>
            <tr>
              <th>Nom</th>
              <th>Préfixe</th>
              <th>Portées</th>
              <th>IP</th>
              <th>Dernier appel</th>
              <th>Expire</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.keys.map((k) => (
              <tr key={k.id} style={k.revokedAt ? { opacity: 0.55 } : undefined}>
                <td>
                  <b>{k.name}</b>
                </td>
                <td className="mono">mlk_{k.prefix}…</td>
                <td className="mono">{k.scopes.join(', ')}</td>
                <td className="mono">{k.allowedIps.length ? k.allowedIps.join(', ') : <span className="b w">toutes</span>}</td>
                <td>{fmtDate(k.lastUsedAt)}</td>
                <td>{k.revokedAt ? <span className="b x">révoquée</span> : k.expiresAt ? fmtDate(k.expiresAt) : <span className="b w">jamais</span>}</td>
                <td>
                  {!k.revokedAt && (
                    <button className="btn s g" onClick={() => revoke(k)}>
                      Révoquer
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
