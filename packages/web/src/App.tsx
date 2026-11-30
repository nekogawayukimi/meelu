import { createContext, useContext, useEffect, useState } from 'react';
import { NavLink, Route, Routes, Navigate, useLocation } from 'react-router-dom';
import { api, setCsrf, type Me } from './api';
import { Login, Setup } from './pages/Auth';
import { Dashboard } from './pages/Dashboard';
import { Domains, DomainDetail } from './pages/Domains';
import { Mailboxes } from './pages/Mailboxes';
import { ApiKeys } from './pages/ApiKeys';
import { Security } from './pages/Security';
import { SettingsPage } from './pages/Settings';
import { Certificates } from './pages/Certificates';
import { Lists, ListDetail } from './pages/Lists';

interface Session {
  me: Me;
  mode: 'prod' | 'local';
  hostname: string;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}
const SessionCtx = createContext<Session | null>(null);
export const useSession = () => useContext(SessionCtx)!;

const NAV: [string, string][] = [
  ['/', 'Tableau de bord'],
  ['/domaines', 'Domaines'],
  ['/boites', 'Boîtes et alias'],
  ['/listes', 'Listes de diffusion'],
  ['/certificats', 'Certificats'],
  ['/cles-api', 'Clés API'],
  ['/securite', 'Sécurité et journaux'],
  ['/parametres', 'Paramètres'],
];

export function App() {
  const [state, setState] = useState<'loading' | 'setup' | 'login' | 'ready'>('loading');
  const [me, setMe] = useState<Me>();
  const [info, setInfo] = useState({ mode: 'local' as 'prod' | 'local', hostname: '' });
  const loc = useLocation();

  const refresh = async () => {
    try {
      const m = await api<Me>('/auth/me');
      setCsrf(m.csrf);
      setMe(m);
      const s = await api<{ mode: 'prod' | 'local'; hostname: string }>('/settings');
      setInfo({ mode: s.mode, hostname: s.hostname });
      setState('ready');
    } catch {
      const s = await api<{ needed: boolean }>('/setup').catch(() => ({ needed: false }));
      setState(s.needed ? 'setup' : 'login');
    }
  };
  useEffect(() => {
    void refresh();
  }, []);

  const logout = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setCsrf(undefined);
    setMe(undefined);
    setState('login');
  };

  if (state === 'loading') return <div className="center muted">Chargement…</div>;
  if (state === 'setup' || loc.pathname === '/setup') return <Setup onDone={() => setState('login')} />;
  if (state === 'login' || !me) return <Login onDone={refresh} />;

  return (
    <SessionCtx.Provider value={{ me, ...info, refresh, logout }}>
      <div className="app">
        <aside>
          <div className="logo">
            <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
              <rect x="1" y="5" width="26" height="18" rx="3" fill="currentColor" />
              <path d="M3 8 L14 16 L25 8" fill="none" stroke="#ffe600" strokeWidth="2.5" strokeLinejoin="round" />
            </svg>
            Meelu
          </div>
          <nav>
            {NAV.map(([to, label]) => (
              <NavLink key={to} to={to} end={to === '/'}>
                {label}
              </NavLink>
            ))}
          </nav>
          <div className="host">
            Serveur<b>{info.hostname}</b>
          </div>
        </aside>
        <main>
          <div className="bar">
            <NavLink className="chip" to="/parametres" title="Modifier dans Paramètres">
              <i className={`dot ${info.mode === 'local' ? 'w' : ''}`} />
              Mode {info.mode === 'local' ? 'local' : 'production'}
            </NavLink>
            <span className="muted">{me.username}</span>
            <button className="btn s g" onClick={logout}>
              Se déconnecter
            </button>
          </div>
          <div className="content">
            <Routes>
              <Route path="/" element={<Dashboard />} />
              <Route path="/domaines" element={<Domains />} />
              <Route path="/domaines/:name" element={<DomainDetail />} />
              <Route path="/boites" element={<Mailboxes />} />
              <Route path="/listes" element={<Lists />} />
              <Route path="/listes/:address" element={<ListDetail />} />
              <Route path="/certificats" element={<Certificates />} />
              <Route path="/cles-api" element={<ApiKeys />} />
              <Route path="/securite" element={<Security />} />
              <Route path="/parametres" element={<SettingsPage />} />
              <Route path="*" element={<Navigate to="/" />} />
            </Routes>
          </div>
        </main>
      </div>
    </SessionCtx.Provider>
  );
}
