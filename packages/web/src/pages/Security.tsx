import { useState, type FormEvent } from 'react';
import { api, fmtDate, getCsrf } from '../api';
import { useAction, useResource } from '../hooks';
import { useSession } from '../App';

interface AuditRow {
  id: number;
  ts: number;
  actor: string;
  action: string;
  target: string | null;
  ip: string | null;
}

export function Security() {
  const { me, refresh } = useSession();
  const audit = useResource<AuditRow[]>('/audit?limit=200');
  const act = useAction();
  const [setup, setSetup] = useState<{ secret: string; uri: string }>();
  const [code, setCode] = useState('');
  const [pw, setPw] = useState({ current: '', next: '' });
  const [msg, setMsg] = useState<string>();

  const startTotp = () => act.run(async () => setSetup(await api('/auth/totp/setup', { method: 'POST' })));
  const enableTotp = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api('/auth/totp/enable', { method: 'POST', body: { code } }));
    if (r) {
      setSetup(undefined);
      setMsg('Double authentification activée.');
      await refresh();
    }
  };
  const changePw = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await act.run(async () => {
      await api('/auth/password', { method: 'POST', body: pw });
      return true;
    });
    if (ok) await refresh(); // toutes les sessions sont fermées : retour à la connexion
  };

  return (
    <>
      <div className="head">
        <div>
          <h1>Sécurité et journaux</h1>
          <p>Votre compte et le journal d'audit du serveur (non modifiable).</p>
        </div>
      </div>
      {act.error && <div className="err">{act.error}</div>}
      {msg && <div className="okmsg">{msg}</div>}
      <div className="grid g2">
        <div className="card">
          <h2>Double authentification (TOTP)</h2>
          {me.totpEnabled ? (
            <p>
              <span className="b">Active</span> Un code est demandé à chaque connexion.
            </p>
          ) : setup ? (
            <form onSubmit={enableTotp}>
              <p>Ajoutez ce compte dans votre application (Aegis, 2FAS, Google Authenticator…) avec la clé ci-dessous, puis saisissez le code affiché.</p>
              <div className="key" style={{ marginBottom: 8 }}>
                {setup.secret.match(/.{1,4}/g)?.join(' ')}
              </div>
              <p className="mono muted" style={{ fontSize: 12 }}>
                {setup.uri}
              </p>
              <div className="inline">
                <input className="in mono" style={{ maxWidth: 140 }} inputMode="numeric" pattern="\d{6}" value={code} onChange={(e) => setCode(e.target.value)} aria-label="Code" required />
                <button className="btn p" disabled={act.busy}>
                  Activer
                </button>
              </div>
            </form>
          ) : (
            <>
              <p className="warnbox">Non activée. Fortement recommandé, obligatoire en production.</p>
              <button className="btn p" onClick={startTotp}>
                Configurer
              </button>
            </>
          )}
        </div>
        <form className="card" onSubmit={changePw}>
          <h2>Mot de passe</h2>
          <div className="f">
            <label htmlFor="cp">Mot de passe actuel</label>
            <input id="cp" className="in" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required />
          </div>
          <div className="f">
            <label htmlFor="np">Nouveau mot de passe</label>
            <input id="np" className="in" type="password" autoComplete="new-password" minLength={12} value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required />
            <small>Toutes vos sessions seront fermées.</small>
          </div>
          <button className="btn g" disabled={act.busy}>
            Changer le mot de passe
          </button>
        </form>
      </div>
      <div className="card scroll">
        <h2>Journal d'audit</h2>
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Acteur</th>
              <th>Action</th>
              <th>Cible</th>
              <th>IP</th>
            </tr>
          </thead>
          <tbody>
            {audit.data?.map((a) => (
              <tr key={a.id}>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(a.ts)}</td>
                <td>{a.actor}</td>
                <td className="mono">{a.action}</td>
                <td className="mono">{a.target}</td>
                <td className="mono">{a.ip}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Bans />
      <Backup />
    </>
  );
}

function Bans() {
  const { me } = useSession();
  const bans = useResource<Record<string, string[]>>('/system/bans');
  const act = useAction();
  const unban = (jail: string, ip: string) =>
    void act.run(async () => (await api(`/system/bans/${jail}/${encodeURIComponent(ip)}`, { method: 'DELETE' }), await bans.reload()));
  const all = Object.entries(bans.data ?? {}).flatMap(([jail, ips]) => ips.map((ip) => ({ jail, ip })));
  return (
    <div className="card">
      <h2>Adresses bannies (fail2ban)</h2>
      <p className="muted">Après 8 échecs d'authentification SMTP ou IMAP en une heure, l'adresse est bloquée 24 heures.</p>
      {bans.error && <div className="err">{bans.error}</div>}
      {act.error && <div className="err">{act.error}</div>}
      {all.map((b) => (
        <div className="row" key={`${b.jail}-${b.ip}`}>
          <span>
            <span className="mono">{b.ip}</span> <span className="b n">{b.jail === 'dovecot' ? 'IMAP' : 'SMTP'}</span>
          </span>
          {me.role === 'admin' && (
            <button className="btn s g" onClick={() => unban(b.jail, b.ip)}>
              Débloquer
            </button>
          )}
        </div>
      ))}
      {bans.data && all.length === 0 && <p className="muted">Aucune adresse bannie.</p>}
    </div>
  );
}

function Backup() {
  const { me } = useSession();
  const [pass, setPass] = useState('');
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  if (me.role !== 'admin') return null;
  const download = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(undefined);
    try {
      const res = await fetch('/api/v1/system/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getCsrf() ?? '' },
        credentials: 'same-origin',
        body: JSON.stringify({ passphrase: pass }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { message?: string }).message ?? `Erreur ${res.status}`);
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'meelu.meelubk';
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
      setPass('');
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={download}>
      <h2>Sauvegarde chiffrée</h2>
      <p className="muted">
        Contient la base Meelu (domaines, boîtes, alias, listes, clés DKIM, réglages, journal) et la clé qui protège les secrets, chiffrées avec votre phrase de passe. Les messages
        (/var/vmail) ne sont pas inclus. Restauration : <span className="mono">meelu restore fichier.meelubk</span>.
      </p>
      {err && <div className="err">{err}</div>}
      <div className="f">
        <label htmlFor="bp">Phrase de passe (12 caractères minimum, à conserver à part)</label>
        <input id="bp" className="in" type="password" autoComplete="new-password" minLength={12} value={pass} onChange={(e) => setPass(e.target.value)} required />
      </div>
      <button className="btn g" disabled={busy}>
        {busy ? 'Préparation…' : 'Télécharger la sauvegarde'}
      </button>
    </form>
  );
}
