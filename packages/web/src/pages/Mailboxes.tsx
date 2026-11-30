import { useMemo, useState, type FormEvent } from 'react';
import { api, type Alias, type Domain, type Mailbox } from '../api';
import { useAction, useResource } from '../hooks';

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
/** Four groups of five characters from the browser's CSPRNG (about 99 bits of entropy). */
function generatePassword(): string {
  const r = crypto.getRandomValues(new Uint32Array(20));
  const chars = Array.from(r, (n) => ALPHABET[n % ALPHABET.length]).join('');
  return chars.match(/.{5}/g)!.join('-');
}

export function Mailboxes() {
  const [tab, setTab] = useState<'boites' | 'alias'>('boites');
  const [filter, setFilter] = useState('');
  const domains = useResource<Domain[]>('/domains');
  const boxes = useResource<Mailbox[]>('/mailboxes');
  const aliases = useResource<Alias[]>('/aliases');
  // Indisponible sans meelu-agent (développement) : la colonne affiche alors « — ».
  const usage = useResource<Record<string, number>>('/mailboxes/usage');
  const act = useAction();
  const [created, setCreated] = useState<string>();

  const [local, setLocal] = useState('');
  const [domain, setDomain] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState(generatePassword);
  const [quota, setQuota] = useState(5120);
  const [src, setSrc] = useState('');
  const [dst, setDst] = useState('');

  const dom = domain || domains.data?.[0]?.name || '';
  const f = filter.toLowerCase();
  const shownBoxes = useMemo(() => boxes.data?.filter((b) => (b.address + b.name).toLowerCase().includes(f)), [boxes.data, f]);
  const shownAliases = useMemo(() => aliases.data?.filter((a) => (a.source + a.destinations.join()).toLowerCase().includes(f)), [aliases.data, f]);

  const addBox = async (e: FormEvent) => {
    e.preventDefault();
    const address = `${local}@${dom}`;
    const r = await act.run(() => api<Mailbox>('/mailboxes', { method: 'POST', body: { address, name, password, quotaMb: quota } }));
    if (r) {
      setCreated(`Boîte ${address} créée. Mot de passe initial : ${password}`);
      setLocal('');
      setName('');
      setPassword(generatePassword());
      await boxes.reload();
    }
  };
  const addAlias = async (e: FormEvent) => {
    e.preventDefault();
    const destinations = dst.split(/[\s,;]+/).filter(Boolean);
    const r = await act.run(() => api<Alias>('/aliases', { method: 'POST', body: { source: src, destinations } }));
    if (r) {
      setSrc('');
      setDst('');
      await aliases.reload();
    }
  };
  const toggleBox = (b: Mailbox) => act.run(async () => (await api(`/mailboxes/${b.address}`, { method: 'PATCH', body: { active: !b.active } }), await boxes.reload()));
  const delBox = (b: Mailbox) => {
    if (prompt(`Tapez ${b.address} pour supprimer cette boîte.`) !== b.address) return;
    void act.run(async () => (await api(`/mailboxes/${b.address}`, { method: 'DELETE' }), await boxes.reload()));
  };
  const delAlias = (a: Alias) => act.run(async () => (await api(`/aliases/${encodeURIComponent(a.source)}`, { method: 'DELETE' }), await aliases.reload()));

  return (
    <>
      <div className="head">
        <div>
          <h1>Boîtes et alias</h1>
          <p>Mots de passe hashés en Argon2id, jamais réaffichés après création.</p>
        </div>
      </div>
      <div className="tabs">
        <button className={tab === 'boites' ? 'on' : ''} onClick={() => setTab('boites')}>
          Boîtes ({boxes.data?.length ?? 0})
        </button>
        <button className={tab === 'alias' ? 'on' : ''} onClick={() => setTab('alias')}>
          Alias ({aliases.data?.length ?? 0})
        </button>
      </div>
      {act.error && <div className="err">{act.error}</div>}
      {created && <div className="okmsg mono">{created}</div>}
      {!domains.data?.length && <div className="warnbox">Ajoutez d'abord un domaine.</div>}

      {tab === 'boites' ? (
        <form className="card" onSubmit={addBox}>
          <h2>Nouvelle boîte</h2>
          <div className="grid g2">
            <div className="f">
              <label htmlFor="lp">Adresse</label>
              <div className="inline" style={{ flexWrap: 'nowrap' }}>
                <input id="lp" className="in mono" value={local} onChange={(e) => setLocal(e.target.value)} required />
                <select className="in" value={dom} onChange={(e) => setDomain(e.target.value)} aria-label="Domaine">
                  {domains.data?.map((d) => (
                    <option key={d.id} value={d.name}>
                      @{d.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="f">
              <label htmlFor="nm">Nom affiché</label>
              <input id="nm" className="in" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="f">
              <label htmlFor="pw">Mot de passe initial</label>
              <div className="inline" style={{ flexWrap: 'nowrap' }}>
                <input id="pw" className="in mono" value={password} onChange={(e) => setPassword(e.target.value)} minLength={12} required />
                <button type="button" className="btn s g" onClick={() => setPassword(generatePassword())}>
                  Générer
                </button>
              </div>
            </div>
            <div className="f">
              <label htmlFor="q">Quota</label>
              <select id="q" className="in" value={quota} onChange={(e) => setQuota(Number(e.target.value))}>
                <option value={1024}>1 Go</option>
                <option value={5120}>5 Go</option>
                <option value={10240}>10 Go</option>
                <option value={0}>Illimité</option>
              </select>
            </div>
          </div>
          <button className="btn p" disabled={act.busy || !dom}>
            Créer la boîte
          </button>
        </form>
      ) : (
        <form className="card" onSubmit={addAlias}>
          <h2>Nouvel alias</h2>
          <div className="grid g2">
            <div className="f">
              <label htmlFor="src">Adresse</label>
              <input id="src" className="in mono" placeholder="info@exemple.fr ou @exemple.fr" value={src} onChange={(e) => setSrc(e.target.value)} required />
              <small>@domaine seul crée un catch-all.</small>
            </div>
            <div className="f">
              <label htmlFor="dst">Remettre à</label>
              <input id="dst" className="in mono" placeholder="contact@exemple.fr, autre@exemple.fr" value={dst} onChange={(e) => setDst(e.target.value)} required />
            </div>
          </div>
          <button className="btn p" disabled={act.busy}>
            Créer l'alias
          </button>
        </form>
      )}

      <input className="in" style={{ maxWidth: 320, marginBottom: 12 }} placeholder="Filtrer…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filtrer" />
      <div className="card scroll">
        {tab === 'boites' ? (
          <table>
            <thead>
              <tr>
                <th>Adresse</th>
                <th>Nom</th>
                <th>Utilisé / quota</th>
                <th>État</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shownBoxes?.map((b) => (
                <tr key={b.id}>
                  <td className="mono">{b.address}</td>
                  <td>{b.name}</td>
                  <td className="nw">
                    {usage.data?.[b.address] !== undefined ? `${usage.data[b.address]!.toLocaleString('fr-FR')} Mo / ` : '— / '}
                    {b.quotaMb ? `${(b.quotaMb / 1024).toLocaleString('fr-FR')} Go` : 'illimité'}
                  </td>
                  <td>{b.active ? <span className="b">Active</span> : <span className="b x">Suspendue</span>}</td>
                  <td>
                    <div className="inline">
                      <button className="btn s g" onClick={() => toggleBox(b)}>
                        {b.active ? 'Suspendre' : 'Réactiver'}
                      </button>
                      <button className="btn s g" onClick={() => delBox(b)}>
                        Supprimer
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Adresse</th>
                <th>Remis à</th>
                <th>Type</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shownAliases?.map((a) => (
                <tr key={a.id}>
                  <td className="mono">{a.source}</td>
                  <td className="mono">{a.destinations.join(', ')}</td>
                  <td>
                    <span className="b n">{a.catchAll ? 'Catch-all' : 'Alias'}</span>
                  </td>
                  <td>
                    <button className="btn s g" onClick={() => delAlias(a)}>
                      Supprimer
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
