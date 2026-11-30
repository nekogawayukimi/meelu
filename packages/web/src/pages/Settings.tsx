import { useEffect, useState, type FormEvent } from 'react';
import { api, fmtDate, type Settings } from '../api';
import { useAction, useResource } from '../hooks';
import { useSession } from '../App';

const MODES = {
  prod: {
    t: 'Production',
    p: 'Serveur exposé sur Internet, domaines publics',
    l: ["Certificats Let's Encrypt via ACME", 'Ports 25, 465, 587, 993 ouverts au monde', 'Interface limitée aux IP déclarées', 'Contrôles DNS inverse, listes noires, relais ouvert'],
  },
  local: {
    t: 'Local',
    p: 'Réseau interne, tests ou usage domestique',
    l: ['Certificats signés par la CA interne Meelu', 'SMTP accepté depuis le LAN uniquement', 'Interface liée à 127.0.0.1', 'Envoi externe via un relais (smarthost) ou désactivé'],
  },
} as const;

interface Provider {
  connected: boolean;
  since?: number;
  zones?: { id: string; name: string; status: string }[];
}

const list = (s: string) => s.split(/[\s,;]+/).filter(Boolean);

export function SettingsPage() {
  const session = useSession();
  const s = useResource<Settings>('/settings');
  const cf = useResource<Provider>('/dns-provider');
  const act = useAction();
  const [pick, setPick] = useState<'prod' | 'local'>(session.mode);
  const [confirmHost, setConfirmHost] = useState('');
  const [adminIps, setAdminIps] = useState('');
  const [lan, setLan] = useState('');
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState<string>();
  const [relayHost, setRelayHost] = useState('');
  const [relayUser, setRelayUser] = useState('');
  const [relayPassword, setRelayPassword] = useState('');
  const [uiHost, setUiHost] = useState('');
  const [helo, setHelo] = useState('');

  useEffect(() => {
    if (!s.data) return;
    setAdminIps(s.data.adminIps.join(', '));
    setLan(s.data.lanNetworks.join(', '));
    setRelayHost(s.data.relayHost ?? '');
    setRelayUser(s.data.relayUser ?? '');
    setUiHost(s.data.uiHostname);
    setHelo(s.data.heloName ?? '');
  }, [s.data]);

  const switchMode = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api<{ applied?: { ok: boolean } }>('/settings', { method: 'PATCH', body: { mode: pick, confirmHostname: confirmHost } }));
    if (r) {
      setMsg(r.applied?.ok === false ? 'Mode enregistré, mais la configuration n’a pas pu être appliquée entièrement : voir le journal.' : 'Mode changé et configuration appliquée.');
      setConfirmHost('');
      await Promise.all([s.reload(), session.refresh()]);
    }
  };
  const saveNetworks = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api('/settings', { method: 'PATCH', body: { adminIps: list(adminIps), lanNetworks: list(lan) } }));
    if (r) {
      setMsg('Réseaux enregistrés.');
      await s.reload();
    }
  };
  const saveRelay = async (e: FormEvent) => {
    e.preventDefault();
    const host = relayHost.trim();
    const body: Record<string, unknown> = { relayHost: host || null, relayUser: host && relayUser.trim() ? relayUser.trim() : null };
    if (relayPassword) body.relayPassword = relayPassword;
    const r = await act.run(() => api<{ applied?: { ok: boolean } }>('/settings', { method: 'PATCH', body }));
    if (r) {
      setRelayPassword('');
      setMsg(r.applied?.ok === false ? 'Relais enregistré, mais Postfix n’a pas pu être rechargé : voir le journal.' : 'Relais enregistré et appliqué.');
      await s.reload();
    }
  };
  const saveUiHost = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api<{ applied?: { ok: boolean } }>('/settings', { method: 'PATCH', body: { uiHostname: uiHost.trim().toLowerCase() || null } }));
    if (r) {
      setMsg(
        r.applied?.ok === false
          ? 'Domaine enregistré, mais nginx n’a pas pu être rechargé : voir le journal.'
          : 'Vhost nginx mis à jour. Le certificat sera étendu à ce domaine dès qu’il pointera vers le serveur.',
      );
      await s.reload();
    }
  };
  const saveHelo = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api<{ applied?: { ok: boolean } }>('/settings', { method: 'PATCH', body: { heloName: helo.trim().toLowerCase() || null } }));
    if (r) {
      setMsg(r.applied?.ok === false ? 'Nom enregistré, mais Postfix n’a pas pu être rechargé : voir le journal.' : 'Nom d’envoi enregistré et appliqué.');
      await s.reload();
    }
  };
  const connect = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run(() => api('/dns-provider', { method: 'PUT', body: { token: token.trim() } }));
    if (r) {
      setToken('');
      setMsg('Cloudflare connecté.');
      await cf.reload();
    }
  };
  const disconnect = () => {
    if (!confirm('Supprimer le jeton Cloudflare ?')) return;
    void act.run(async () => (await api('/dns-provider', { method: 'DELETE' }), await cf.reload()));
  };

  return (
    <>
      <div className="head">
        <div>
          <h1>Paramètres</h1>
          <p>Configuration générale du serveur</p>
        </div>
      </div>
      {act.error && <div className="err">{act.error}</div>}
      {msg && <div className="okmsg">{msg}</div>}

      <form className="card" onSubmit={switchMode}>
        <h2>Mode de fonctionnement</h2>
        <div className="opts">
          {(['prod', 'local'] as const).map((k) => (
            <button type="button" key={k} className={`opt ${pick === k ? 'sel' : ''}`} onClick={() => setPick(k)} aria-pressed={pick === k}>
              <b>{MODES[k].t}</b> {session.mode === k && <span className="b">Actuel</span>}
              <div className="muted">{MODES[k].p}</div>
              <ul>
                {MODES[k].l.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </button>
          ))}
        </div>
        {pick !== session.mode && (
          <>
            <div className="warnbox">
              {pick === 'local'
                ? 'Le pare-feu fermera 25, 465, 587 et 993 à Internet. Les boîtes, alias et clés sont conservés.'
                : "Le pare-feu ouvrira 25, 80, 443, 465, 587 et 993 à Internet. Votre IP actuelle sera ajoutée aux IP autorisées pour l'interface si la liste est vide."}
            </div>
            <div className="f">
              <label htmlFor="ch">Tapez le nom d'hôte ({session.hostname}) pour confirmer</label>
              <input id="ch" className="in mono" value={confirmHost} onChange={(e) => setConfirmHost(e.target.value)} required />
            </div>
            <button className="btn p" disabled={act.busy || confirmHost !== session.hostname}>
              Passer en mode {MODES[pick].t.toLowerCase()}
            </button>
          </>
        )}
      </form>

      <div className="card">
        <h2>Cloudflare</h2>
        <p className="muted">Meelu crée et met à jour les enregistrements DNS des domaines mail (MX, SPF, DKIM, DMARC, MTA-STS). Il ne supprime jamais rien et ne touche pas aux autres enregistrements.</p>
        {cf.error && <div className="err">{cf.error}</div>}
        {cf.data?.connected ? (
          <>
            <div className="row">
              <div>
                <span className="b">Connecté</span> depuis le {fmtDate(cf.data.since ?? null)}
              </div>
              <button className="btn s g" onClick={disconnect}>
                Déconnecter
              </button>
            </div>
            <div className="row">
              <div>
                Zones accessibles : <span className="mono">{cf.data.zones?.map((z) => z.name).join(', ') || 'aucune'}</span>
              </div>
            </div>
          </>
        ) : (
          <form onSubmit={connect}>
            <div className="warnbox">
              Dans Cloudflare (Mon profil, Jetons API), créez un jeton avec seulement <b className="mono">Zone · DNS · Modifier</b> et <b className="mono">Zone · Zone · Lire</b>, limité aux zones de vos domaines mail. Une clé API globale est refusée.
            </div>
            <div className="f">
              <label htmlFor="cft">Jeton API</label>
              <input id="cft" className="in mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required />
              <small>Vérifié auprès de Cloudflare, puis chiffré au repos.</small>
            </div>
            <button className="btn p" disabled={act.busy}>
              Connecter Cloudflare
            </button>
          </form>
        )}
      </div>

      {s.data?.proxy === 'nginx' && (
        <form className="card" onSubmit={saveUiHost}>
          <h2>Adresse de l'interface</h2>
          <p className="muted">L'interface est publiée par nginx, dans un vhost généré par Meelu (fichier /etc/nginx/conf.d/meelu.conf). Le domaine doit pointer vers ce serveur.</p>
          <div className="f">
            <label htmlFor="ui">Domaine ou sous-domaine</label>
            <input id="ui" className="in mono" value={uiHost} onChange={(e) => setUiHost(e.target.value)} placeholder={session.hostname} />
            <small>Vide pour utiliser {session.hostname}. Ensuite, ouvrez l'interface à cette nouvelle adresse.</small>
          </div>
          <button className="btn g" disabled={act.busy}>
            Enregistrer
          </button>
        </form>
      )}

      <form className="card" onSubmit={saveHelo}>
        <h2>DNS inverse</h2>
        <p className="muted">
          Le DNS inverse (PTR) de l'adresse IP du serveur, fixé par l'hébergeur, n'a pas à être {session.hostname}. S'il porte un autre nom, indiquez-le ici :
          Postfix se présentera sous ce nom en envoi (HELO), comme l'attendent les serveurs destinataires. Ce nom doit lui-même pointer vers l'adresse IP du serveur.
        </p>
        <div className="f">
          <label htmlFor="helo">Nom du DNS inverse</label>
          <input id="helo" className="in mono" value={helo} onChange={(e) => setHelo(e.target.value)} placeholder={session.hostname} />
          <small>Vide quand le DNS inverse est {session.hostname}. Vérification : dig -x &lt;adresse IP du serveur&gt;.</small>
        </div>
        <button className="btn g" disabled={act.busy}>
          Enregistrer
        </button>
      </form>

      <form className="card" onSubmit={saveRelay}>
        <h2>Relais sortant</h2>
        <p className="muted">Facultatif : tout le courrier sortant passe par ce serveur (fournisseur d'accès, service d'envoi). Utile en mode local ou quand le port 25 sortant est bloqué.</p>
        <div className="grid g2">
          <div className="f">
            <label htmlFor="rh">Serveur</label>
            <input id="rh" className="in mono" value={relayHost} onChange={(e) => setRelayHost(e.target.value)} placeholder="[smtp.fournisseur.fr]:587" />
            <small>Vide pour envoyer directement. Port 587 (STARTTLS) ou 465 (TLS).</small>
          </div>
          <div className="f">
            <label htmlFor="ru">Identifiant (si le relais demande une authentification)</label>
            <input id="ru" className="in mono" value={relayUser} onChange={(e) => setRelayUser(e.target.value)} autoComplete="off" />
          </div>
          <div className="f">
            <label htmlFor="rp">Mot de passe</label>
            <input
              id="rp"
              className="in mono"
              type="password"
              autoComplete="new-password"
              value={relayPassword}
              onChange={(e) => setRelayPassword(e.target.value)}
              placeholder={s.data?.relayPasswordSet ? 'Enregistré (laisser vide pour le garder)' : ''}
            />
            <small>Chiffré au repos ; seul Postfix le lit, dans un fichier réservé à root.</small>
          </div>
        </div>
        <button className="btn g" disabled={act.busy}>
          Enregistrer le relais
        </button>
      </form>

      <form className="card" onSubmit={saveNetworks}>
        <h2>Réseaux</h2>
        <div className="grid g2">
          <div className="f">
            <label htmlFor="ai">IP autorisées pour l'interface (production)</label>
            <input id="ai" className="in mono" value={adminIps} onChange={(e) => setAdminIps(e.target.value)} placeholder="192.0.2.0/24, 2001:db8::/48" />
          </div>
          <div className="f">
            <label htmlFor="lan">Réseaux locaux autorisés (mode local)</label>
            <input id="lan" className="in mono" value={lan} onChange={(e) => setLan(e.target.value)} placeholder="192.168.1.0/24" />
          </div>
        </div>
        <button className="btn g" disabled={act.busy}>
          Enregistrer
        </button>
      </form>
    </>
  );
}
