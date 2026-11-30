import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAction } from '../hooks';

export function Login({ onDone }: { onDone: () => Promise<void> }) {
  const [step, setStep] = useState<'password' | 'totp'>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const { busy, error, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (step === 'password') {
      const r = await run(() => api<{ totpRequired: boolean }>('/auth/login', { method: 'POST', body: { username, password } }));
      if (!r) return;
      if (r.totpRequired) setStep('totp');
      else await onDone();
    } else {
      const r = await run(() => api('/auth/totp', { method: 'POST', body: { code } }));
      if (r !== undefined) await onDone();
    }
  };

  return (
    <div className="center">
      <form className="card login" onSubmit={submit}>
        <h1 style={{ marginBottom: 18 }}>Meelu</h1>
        {error && <div className="err">{error}</div>}
        {step === 'password' ? (
          <>
            <div className="f">
              <label htmlFor="u">Identifiant</label>
              <input id="u" className="in" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
            </div>
            <div className="f">
              <label htmlFor="p">Mot de passe</label>
              <input id="p" className="in" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </div>
          </>
        ) : (
          <div className="f">
            <label htmlFor="c">Code de l'application d'authentification</label>
            <input id="c" className="in mono" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" value={code} onChange={(e) => setCode(e.target.value)} autoFocus required />
          </div>
        )}
        <button className="btn p" disabled={busy} style={{ width: '100%', justifyContent: 'center' }}>
          {step === 'password' ? 'Se connecter' : 'Valider'}
        </button>
      </form>
    </div>
  );
}

/** First run: the one-time token arrives in the URL fragment (never sent to the server logs). */
export function Setup({ onDone }: { onDone: () => void }) {
  const token = window.location.hash.slice(1);
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const { busy, error, run, setError } = useAction();
  const navigate = useNavigate();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) return setError('Les deux mots de passe ne correspondent pas');
    const r = await run(() => api('/setup', { method: 'POST', body: { token, username, password } }));
    if (r !== undefined) {
      navigate('/', { replace: true });
      onDone();
    }
  };

  return (
    <div className="center">
      <form className="card login" onSubmit={submit}>
        <h1 style={{ marginBottom: 8 }}>Bienvenue sur Meelu</h1>
        <p className="muted">Créez le compte administrateur. Vous activerez la double authentification juste après.</p>
        {!token && <div className="err">Lien incomplet : ouvrez le lien affiché par l'installeur (commande « meelu setup-link »).</div>}
        {error && <div className="err">{error}</div>}
        <div className="f">
          <label htmlFor="su">Identifiant</label>
          <input id="su" className="in" value={username} onChange={(e) => setUsername(e.target.value)} required />
        </div>
        <div className="f">
          <label htmlFor="sp">Mot de passe</label>
          <input id="sp" className="in" type="password" autoComplete="new-password" minLength={12} value={password} onChange={(e) => setPassword(e.target.value)} required />
          <small>12 caractères minimum. Une phrase de passe est idéale.</small>
        </div>
        <div className="f">
          <label htmlFor="sc">Confirmation</label>
          <input id="sc" className="in" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
        </div>
        <button className="btn p" disabled={busy || !token} style={{ width: '100%', justifyContent: 'center' }}>
          Créer le compte
        </button>
      </form>
    </div>
  );
}
