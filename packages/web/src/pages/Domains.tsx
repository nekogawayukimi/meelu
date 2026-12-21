import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, fmtDate, type Domain, type DkimKey, type RecordCheck } from '../api';
import { useAction, useResource } from '../hooks';
import { useSession } from '../App';

export function Domains() {
  const { data, error, reload } = useResource<Domain[]>('/domains');
  const [name, setName] = useState('');
  const act = useAction();
  const nav = useNavigate();

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const d = await act.run(() => api<Domain>('/domains', { method: 'POST', body: { name } }));
    if (d) {
      setName('');
      await reload();
      nav(`/domaines/${d.name}`);
    }
  };

  return (
    <>
      <div className="head">
        <div>
          <h1>Domaines</h1>
          <p>Chaque domaine reçoit deux clés DKIM (ed25519 et RSA 2048) à sa création.</p>
        </div>
      </div>
      <form className="card inline" onSubmit={add}>
        <input className="in mono" style={{ flex: 1, maxWidth: 360 }} placeholder="exemple.fr" value={name} onChange={(e) => setName(e.target.value)} aria-label="Nouveau domaine" required />
        <button className="btn p" disabled={act.busy}>
          Ajouter le domaine
        </button>
      </form>
      {(error || act.error) && <div className="err">{error ?? act.error}</div>}
      <div className="card scroll">
        <table>
          <thead>
            <tr>
              <th>Domaine</th>
              <th>Boîtes</th>
              <th>Alias</th>
              <th>Créé le</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.map((d) => (
              <tr key={d.id}>
                <td className="mono">
                  <b>{d.name}</b>
                </td>
                <td>{d.mailboxes}</td>
                <td>{d.aliases}</td>
                <td>{fmtDate(d.createdAt)}</td>
                <td>
                  <Link className="btn s g" to={`/domaines/${d.name}`}>
                    DNS et DKIM
                  </Link>
                </td>
              </tr>
            ))}
            {data?.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  Aucun domaine pour l'instant.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

interface Plan {
  zone: { id: string; name: string };
  changes: { action: 'create' | 'update'; before?: string; body: { type: string; name: string; content: string; priority?: number }; purpose: string }[];
  conflicts: RecordCheck[];
}

const STATUS: Record<string, [string, string]> = {
  ok: ['', 'OK'],
  different: ['w', 'Différent'],
  missing: ['x', 'Absent'],
  conflict: ['x', 'En double'],
};

export function DomainDetail() {
  const name = useParams().name!;
  const nav = useNavigate();
  const dom = useResource<Domain & { dkim: DkimKey[] }>(`/domains/${name}`);
  const expected = useResource<RecordCheck[]>(`/domains/${name}/dns`);
  const [checked, setChecked] = useState<RecordCheck[]>();
  const [plan, setPlan] = useState<Plan>();
  const [msg, setMsg] = useState<string>();
  const act = useAction();

  const rows = checked ?? expected.data ?? [];
  const okCount = checked?.filter((r) => r.status === 'ok').length;

  const check = () => act.run(async () => setChecked(await api<RecordCheck[]>(`/domains/${name}/dns/check`, { method: 'POST' })));
  const loadPlan = () =>
    act.run(async () => {
      setMsg(undefined);
      setPlan(await api<Plan>(`/domains/${name}/dns/cloudflare/plan`));
    });
  const apply = () =>
    act.run(async () => {
      const r = await api<{ applied: number }>(`/domains/${name}/dns/cloudflare/apply`, { method: 'POST' });
      setPlan(undefined);
      setMsg(`${r.applied} enregistrement(s) envoyé(s) à Cloudflare. La propagation peut prendre quelques minutes.`);
    });
  const rotate = () =>
    act.run(async () => {
      await api(`/domains/${name}/dkim/rotate`, { method: 'POST' });
      await Promise.all([dom.reload(), expected.reload()]);
      setMsg('Nouvelles clés créées. Publiez-les dans le DNS, attendez la propagation, puis activez-les.');
    });
  const promote = () =>
    act.run(async () => {
      await api(`/domains/${name}/dkim/promote`, { method: 'POST' });
      await Promise.all([dom.reload(), expected.reload()]);
      setMsg('Les nouvelles clés signent désormais les messages.');
    });
  const remove = async () => {
    if (prompt(`Tapez ${name} pour supprimer ce domaine, ses boîtes et ses alias.`) !== name) return;
    const ok = await act.run(async () => {
      await api(`/domains/${name}`, { method: 'DELETE' });
      return true;
    });
    if (ok) nav('/domaines');
  };
  const copy = (v: string) => void navigator.clipboard?.writeText(v).catch(() => undefined);

  return (
    <>
      <div className="head">
        <div>
          <h1 className="mono" style={{ fontSize: 28 }}>
            {name}
          </h1>
          <p>
            {checked ? `${okCount}/${checked.length} enregistrements en place sur les DNS publics` : 'Enregistrements DNS attendus pour ce domaine'}
          </p>
        </div>
        <div className="inline">
          <button className="btn g" onClick={check} disabled={act.busy}>
            Vérifier les DNS
          </button>
          <button className="btn p" onClick={loadPlan} disabled={act.busy}>
            Appliquer via Cloudflare…
          </button>
        </div>
      </div>
      {(act.error || dom.error) && <div className="err">{act.error ?? dom.error}</div>}
      {msg && <div className="okmsg">{msg}</div>}

      {plan && (
        <div className="card">
          <h2>
            Modifications prévues sur la zone <span className="mono">{plan.zone.name}</span>
          </h2>
          {plan.changes.length === 0 && plan.conflicts.length === 0 && <p>Tout est déjà en place.</p>}
          {plan.changes.map((c, i) => (
            <div className="row" key={i}>
              <div>
                <b>{c.action === 'create' ? 'Créer' : 'Modifier'}</b> {c.body.type} <span className="mono">{c.body.name}</span>
                {c.before && <div className="mono muted">avant : {c.before}</div>}
                <div className="mono">{c.body.priority !== undefined ? `${c.body.priority} ` : ''}{c.body.content}</div>
              </div>
            </div>
          ))}
          {plan.conflicts.map((c) => (
            <div className="err" key={c.name + c.purpose}>
              Plusieurs enregistrements {c.purpose.toUpperCase()} existent sur {c.name} : corrigez-les à la main, Meelu n'y touche pas.
            </div>
          ))}
          <div className="inline" style={{ justifyContent: 'flex-end' }}>
            <button className="btn g" onClick={() => setPlan(undefined)}>
              Annuler
            </button>
            {plan.changes.length > 0 && (
              <button className="btn p" onClick={apply} disabled={act.busy}>
                Appliquer {plan.changes.length} modification(s)
              </button>
            )}
          </div>
        </div>
      )}

      <div className="card scroll">
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Nom</th>
              <th>Valeur</th>
              {checked && <th>État</th>}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.type + r.name + r.value}>
                <td>
                  <span className="b n">{r.type}</span>
                </td>
                <td className="mono nw">{r.name}</td>
                <td className="mono">
                  {r.value}
                  {r.status && r.status !== 'ok' && r.found?.length ? <div style={{ color: 'var(--bad)' }}>trouvé : {r.found.join(' | ')}</div> : null}
                </td>
                {checked && (
                  <td>
                    <span className={`b ${STATUS[r.status!]![0]}`}>{STATUS[r.status!]![1]}</span>
                  </td>
                )}
                <td>
                  <button className="btn s g" onClick={() => copy(r.value)}>
                    Copier
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid g2">
        <div className="card">
          <h2>Clés DKIM</h2>
          {dom.data?.dkim.map((k) => (
            <div className="row" key={k.id}>
              <div>
                <b className="mono">{k.selector}</b> · {k.algorithm === 'rsa' ? 'RSA 2048' : 'ed25519'}
                <div className="muted">Créée le {fmtDate(k.createdAt)}</div>
              </div>
              <span className={`b ${k.status === 'active' ? '' : k.status === 'pending' ? 'w' : 'n'}`}>
                {k.status === 'active' ? 'Active' : k.status === 'pending' ? 'En attente' : 'Retirée'}
              </span>
            </div>
          ))}
          <div className="inline" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
            {dom.data?.dkim.some((k) => k.status === 'pending') ? (
              <button className="btn p" onClick={promote} disabled={act.busy}>
                Activer les nouvelles clés
              </button>
            ) : (
              <button className="btn g" onClick={rotate} disabled={act.busy}>
                Préparer une rotation
              </button>
            )}
          </div>
        </div>
        <div className="card">
          <h2>Zone dangereuse</h2>
          <p className="muted">Supprime le domaine, ses boîtes et ses alias de la configuration. Les messages déjà stockés restent sur le disque.</p>
          <button className="btn" style={{ borderColor: 'var(--bad)', color: 'var(--bad)' }} onClick={remove}>
            Supprimer le domaine
          </button>
        </div>
      </div>

      {dom.data && <DkimEnvCard domain={name} keys={dom.data.dkim} />}
    </>
  );
}

interface DkimEnv {
  domain: string;
  selector: string;
  algorithm: 'rsa' | 'ed25519';
  status: DkimKey['status'];
  env: string;
}

/** The private key stays on screen for this long, then the block is masked again. */
const REVEAL_MS = 2 * 60 * 1000;

/**
 * `.env` block for a web app that signs its own mail with the domain's DKIM key.
 * Selector, domain and passphrase are shown at once; the private key only after the
 * admin types their password again, and it is dropped from memory when masked.
 */
function DkimEnvCard({ domain, keys }: { domain: string; keys: DkimKey[] }) {
  const { me } = useSession();
  const [algorithm, setAlgorithm] = useState<'rsa' | 'ed25519'>('rsa');
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const [data, setData] = useState<DkimEnv>();
  const [copied, setCopied] = useState(false);
  const act = useAction();

  const active = keys.find((k) => k.algorithm === algorithm && k.status === 'active');
  const preview = [
    `DKIM_SELECTOR="${active?.selector ?? ''}"`,
    `DKIM_DOMAIN="${domain}"`,
    'DKIM_PASSPHRASE=""',
    'DKIM_PRIVATE_KEY="••••••••"',
  ].join('\n');

  const hide = () => {
    setData(undefined);
    setCopied(false);
  };
  useEffect(() => {
    if (!data) return;
    const t = setTimeout(hide, REVEAL_MS);
    return () => clearTimeout(t);
  }, [data]);
  useEffect(hide, [algorithm, domain]);

  const reveal = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api<DkimEnv>(`/domains/${domain}/dkim/env`, { method: 'POST', body: { password, algorithm } }));
    setPassword('');
    if (r) {
      setData(r);
      setAsking(false);
    }
  };
  const copy = async (v: string) => {
    await navigator.clipboard?.writeText(v).catch(() => undefined);
    setCopied(true);
  };

  return (
    <div className="card">
      <div className="inline" style={{ justifyContent: 'space-between' }}>
        <h2>Configuration pour une application (.env)</h2>
        <div className="tabs" style={{ marginBottom: 0 }} role="group" aria-label="Algorithme">
          <button className={algorithm === 'rsa' ? 'on' : ''} onClick={() => setAlgorithm('rsa')}>
            RSA 2048
          </button>
          <button className={algorithm === 'ed25519' ? 'on' : ''} onClick={() => setAlgorithm('ed25519')}>
            ed25519
          </button>
        </div>
      </div>
      <p className="muted">
        Pour une application web qui signe elle-même ses messages en DKIM (par exemple Nodemailer). RSA est le choix le plus compatible :
        beaucoup de bibliothèques ne savent pas signer en ed25519. Inutile si l'application envoie par le SMTP de Meelu, qui signe déjà
        les messages.
      </p>
      {!active && <div className="err">Aucune clé {algorithm === 'rsa' ? 'RSA' : 'ed25519'} active pour ce domaine.</div>}
      {act.error && <div className="err">{act.error}</div>}
      <pre className="mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 8, padding: 12, maxHeight: 260, overflow: 'auto' }}>
        {data?.env ?? preview}
      </pre>
      {data && (
        <p className="muted">
          La clé privée permet de signer au nom de <b className="mono">{domain}</b> : ne la versionnez pas, gardez-la dans les secrets de
          l'application. Ce bloc se masque automatiquement après 2 minutes.
        </p>
      )}
      {asking && !data && (
        <form className="inline" onSubmit={reveal}>
          <input
            className="in"
            type="password"
            autoComplete="current-password"
            placeholder="Votre mot de passe administrateur"
            aria-label="Mot de passe administrateur"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            style={{ flex: 1, maxWidth: 360 }}
            autoFocus
            required
          />
          <button className="btn g" type="button" onClick={() => (setAsking(false), setPassword(''))}>
            Annuler
          </button>
          <button className="btn p" disabled={act.busy}>
            Afficher la clé privée
          </button>
        </form>
      )}
      <div className="inline" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
        {data ? (
          <>
            <button className="btn g" onClick={hide}>
              Masquer
            </button>
            <button className="btn p" onClick={() => copy(data.env)}>
              {copied ? 'Copié' : 'Copier le bloc'}
            </button>
          </>
        ) : (
          !asking &&
          me.role === 'admin' &&
          active && (
            <button className="btn g" onClick={() => setAsking(true)}>
              Révéler la clé privée…
            </button>
          )
        )}
      </div>
    </div>
  );
}
