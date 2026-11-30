import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, fmtDate, type Domain } from '../api';
import { useAction, useResource } from '../hooks';
import { useSession } from '../App';

type Kind = 'discussion' | 'announce';
type Policy = 'open' | 'confirm' | 'moderate' | 'confirm_then_moderate';
interface MailingList {
  address: string;
  name: string;
  description: string;
  kind: Kind;
  subscriptionPolicy: Policy;
  allowedSenders: string[];
  replyToList: boolean;
  members: number | null;
  createdAt: number;
}
interface Member {
  email: string;
  name: string;
  role: string;
}
interface Held {
  id: number;
  sender: string;
  subject: string;
  reason: string;
  date: string | null;
}

const KIND: Record<Kind, string> = { discussion: 'Discussion', announce: 'Annonce' };
const POLICY: Record<Policy, string> = {
  confirm: 'Confirmation par e-mail',
  confirm_then_moderate: 'Confirmation puis validation',
  moderate: 'Validation par un modérateur',
  open: 'Libre (déconseillé)',
};
const emails = (s: string) => s.split(/[\s,;]+/).filter(Boolean);

export function Lists() {
  const { me } = useSession();
  const lists = useResource<MailingList[]>('/lists');
  const domains = useResource<Domain[]>('/domains');
  const act = useAction();
  const [local, setLocal] = useState('');
  const [domain, setDomain] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<Kind>('discussion');
  const [owners, setOwners] = useState('');

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const d = domain || domains.data?.[0]?.name;
    const r = await act.run(() => api('/lists', { method: 'POST', body: { address: `${local.trim().toLowerCase()}@${d}`, name, kind, owners: emails(owners) } }));
    if (r) {
      setLocal('');
      setName('');
      setOwners('');
      await lists.reload();
    }
  };

  return (
    <>
      <div className="head">
        <div>
          <h1>Listes de diffusion</h1>
          <p>Gérées par Mailman 3. Les adresses des listes sont routées automatiquement par Postfix.</p>
        </div>
      </div>
      {lists.error && <div className="err">{lists.error}</div>}
      {act.error && <div className="err">{act.error}</div>}

      <div className="card scroll">
        <table>
          <thead>
            <tr>
              <th>Adresse</th>
              <th>Nom</th>
              <th>Type</th>
              <th>Abonnés</th>
              <th>Inscription</th>
            </tr>
          </thead>
          <tbody>
            {lists.data?.map((l) => (
              <tr key={l.address}>
                <td className="mono">
                  <Link to={`/listes/${encodeURIComponent(l.address)}`}>{l.address}</Link>
                </td>
                <td>{l.name}</td>
                <td>
                  <span className={`b ${l.kind === 'announce' ? 'w' : 'n'}`}>{KIND[l.kind]}</span>
                </td>
                <td>{l.members ?? '—'}</td>
                <td>{POLICY[l.subscriptionPolicy]}</td>
              </tr>
            ))}
            {lists.data?.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  Aucune liste.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {me.role === 'admin' && (
        <form className="card" onSubmit={create}>
          <h2>Nouvelle liste</h2>
          <div className="grid g2">
            <div className="f">
              <label htmlFor="ll">Adresse</label>
              <div className="inline">
                <input id="ll" className="in mono" style={{ flex: 1 }} value={local} onChange={(e) => setLocal(e.target.value)} placeholder="equipe" required />
                <select className="in" style={{ width: 'auto' }} value={domain} onChange={(e) => setDomain(e.target.value)} aria-label="Domaine">
                  {domains.data?.map((d) => (
                    <option key={d.name} value={d.name}>
                      @{d.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="f">
              <label htmlFor="ln">Nom affiché</label>
              <input id="ln" className="in" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
            <div className="f">
              <label htmlFor="lk">Type</label>
              <select id="lk" className="in" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
                <option value="discussion">Discussion : les abonnés écrivent à la liste</option>
                <option value="announce">Annonce : seuls les expéditeurs autorisés publient</option>
              </select>
            </div>
            <div className="f">
              <label htmlFor="lo">Propriétaires (reçoivent les demandes de modération)</label>
              <input id="lo" className="in mono" value={owners} onChange={(e) => setOwners(e.target.value)} placeholder="lea@exemple.fr" />
            </div>
          </div>
          <button className="btn p" disabled={act.busy || !domains.data?.length}>
            Créer la liste
          </button>
        </form>
      )}
    </>
  );
}

export function ListDetail() {
  const { me } = useSession();
  const address = decodeURIComponent(useParams().address ?? '');
  const base = `/lists/${encodeURIComponent(address)}`;
  const list = useResource<MailingList>(base);
  const [role, setRole] = useState<'member' | 'owner' | 'moderator'>('member');
  const members = useResource<Member[]>(`${base}/members?role=${role}`);
  const held = useResource<Held[]>(`${base}/held`);
  const act = useAction();
  const [email, setEmail] = useState('');
  const [confirmSub, setConfirmSub] = useState(false);
  const [msg, setMsg] = useState<string>();
  const canWrite = me.role === 'admin';

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api<{ pending: boolean }>(`${base}/members`, { method: 'POST', body: { email: email.trim(), role, confirm: confirmSub } }));
    if (r) {
      setMsg(r.pending ? `Un e-mail de confirmation a été envoyé à ${email}.` : `${email} ajouté.`);
      setEmail('');
      await Promise.all([members.reload(), list.reload()]);
    }
  };
  const remove = (m: Member) => {
    if (!confirm(`Retirer ${m.email} ?`)) return;
    void act.run(async () => (await api(`${base}/members/${encodeURIComponent(m.email)}?role=${role}`, { method: 'DELETE' }), await Promise.all([members.reload(), list.reload()])));
  };
  const moderate = (h: Held, action: 'accept' | 'discard' | 'reject') =>
    void act.run(async () => (await api(`${base}/held/${h.id}`, { method: 'POST', body: { action } }), await held.reload()));
  const saveSettings = async (patch: Partial<MailingList>) => {
    const r = await act.run(() => api<MailingList>(base, { method: 'PATCH', body: patch }));
    if (r) {
      list.setData(r);
      setMsg('Réglages enregistrés.');
    }
  };
  const del = async () => {
    if (prompt(`Supprimer la liste et tous ses abonnés ? Tapez ${address} pour confirmer.`) !== address) return;
    const r = await act.run(() => api(base, { method: 'DELETE' }).then(() => true));
    if (r) location.assign('/listes');
  };

  const l = list.data;
  return (
    <>
      <div className="head">
        <div>
          <p>
            <Link to="/listes">Listes</Link>
          </p>
          <h1 className="mono">{address}</h1>
          {l && (
            <p>
              {l.name} · {KIND[l.kind]} · {l.members ?? '—'} abonné(s) · créée le {fmtDate(l.createdAt)}
            </p>
          )}
        </div>
        {canWrite && (
          <button className="btn g" onClick={del}>
            Supprimer
          </button>
        )}
      </div>
      {list.error && <div className="err">{list.error}</div>}
      {act.error && <div className="err">{act.error}</div>}
      {msg && <div className="okmsg">{msg}</div>}

      {held.data && held.data.length > 0 && (
        <div className="card">
          <h2>Messages en attente de modération</h2>
          {held.data.map((h) => (
            <div className="row" key={h.id}>
              <div>
                <b>{h.subject || '(sans objet)'}</b>
                <div className="muted">
                  {h.sender} · {h.reason}
                </div>
              </div>
              {canWrite && (
                <div className="inline">
                  <button className="btn s p" onClick={() => moderate(h, 'accept')}>
                    Publier
                  </button>
                  <button className="btn s g" onClick={() => moderate(h, 'reject')}>
                    Refuser
                  </button>
                  <button className="btn s g" onClick={() => moderate(h, 'discard')}>
                    Ignorer
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <div className="tabs">
          {(['member', 'owner', 'moderator'] as const).map((r) => (
            <button key={r} className={role === r ? 'on' : ''} onClick={() => setRole(r)}>
              {r === 'member' ? 'Abonnés' : r === 'owner' ? 'Propriétaires' : 'Modérateurs'}
            </button>
          ))}
        </div>
        {members.error && <div className="err">{members.error}</div>}
        {members.data?.map((m) => (
          <div className="row" key={m.email}>
            <span>
              <span className="mono">{m.email}</span> {m.name && <span className="muted">{m.name}</span>}
            </span>
            {canWrite && (
              <button className="btn s g" onClick={() => remove(m)}>
                Retirer
              </button>
            )}
          </div>
        ))}
        {members.data?.length === 0 && <p className="muted">Personne pour l'instant.</p>}
        {canWrite && (
          <form className="inline" onSubmit={add} style={{ marginTop: 12 }}>
            <input className="in mono" style={{ flex: 1, minWidth: 220 }} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="adresse@exemple.fr" required aria-label="Adresse à ajouter" />
            {role === 'member' && (
              <label className="chk">
                <input type="checkbox" checked={confirmSub} onChange={(e) => setConfirmSub(e.target.checked)} /> demander confirmation
              </label>
            )}
            <button className="btn p" disabled={act.busy}>
              Ajouter
            </button>
          </form>
        )}
      </div>

      {l && canWrite && (
        <ListSettings key={`${l.kind}-${l.subscriptionPolicy}-${l.allowedSenders.join()}`} list={l} busy={act.busy} onSave={saveSettings} />
      )}
    </>
  );
}

function ListSettings({ list, busy, onSave }: { list: MailingList; busy: boolean; onSave: (p: Partial<MailingList>) => void }) {
  const [f, setF] = useState({ ...list, senders: list.allowedSenders.join(', ') });
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ name: f.name, description: f.description, kind: f.kind, subscriptionPolicy: f.subscriptionPolicy, replyToList: f.replyToList, allowedSenders: emails(f.senders) });
      }}
    >
      <h2>Réglages</h2>
      <div className="grid g2">
        <div className="f">
          <label htmlFor="sn">Nom affiché</label>
          <input id="sn" className="in" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />
        </div>
        <div className="f">
          <label htmlFor="sd">Description</label>
          <input id="sd" className="in" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </div>
        <div className="f">
          <label htmlFor="sk">Type</label>
          <select id="sk" className="in" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind })}>
            <option value="discussion">Discussion</option>
            <option value="announce">Annonce</option>
          </select>
        </div>
        <div className="f">
          <label htmlFor="sp">Inscription</label>
          <select id="sp" className="in" value={f.subscriptionPolicy} onChange={(e) => setF({ ...f, subscriptionPolicy: e.target.value as Policy })}>
            {(Object.keys(POLICY) as Policy[]).map((p) => (
              <option key={p} value={p}>
                {POLICY[p]}
              </option>
            ))}
          </select>
        </div>
        <div className="f">
          <label htmlFor="ss">Expéditeurs autorisés sans modération</label>
          <input id="ss" className="in mono" value={f.senders} onChange={(e) => setF({ ...f, senders: e.target.value })} placeholder="communication@exemple.fr" />
          <small>Pour une liste d'annonce, ce sont les seuls à publier directement ; utilisez des adresses non abonnées.</small>
        </div>
        {f.kind === 'discussion' && (
          <div className="f">
            <label>Réponses</label>
            <label className="chk">
              <input type="checkbox" checked={f.replyToList} onChange={(e) => setF({ ...f, replyToList: e.target.checked })} /> Les réponses vont à la liste
            </label>
          </div>
        )}
      </div>
      <button className="btn g" disabled={busy}>
        Enregistrer
      </button>
    </form>
  );
}
