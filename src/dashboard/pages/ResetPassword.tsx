import { useState } from 'react';
import { Logo } from '../components/Logo';
import { api } from '../lib/api';

function tokenFromHash() {
  try {
    return decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return '';
  }
}

/** Opened from the emailed link: /reset#<token>. Choosing a password also logs you in. */
export function ResetPassword({ onDone }: { onDone: () => void }) {
  const [token] = useState(tokenFromHash);
  const [next, setNext] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('/api/auth/reset', { method: 'POST', json: { token, next } });
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <form onSubmit={submit} className="card w-full max-w-sm p-8">
        <Logo />
        <h1 className="mt-6 text-2xl font-semibold">Choose a new password</h1>
        {token ? (
          <>
            <label className="label mt-6" htmlFor="new-password">
              New password
            </label>
            <input id="new-password" type="password" autoComplete="new-password" minLength={8} className="input" value={next} onChange={(e) => setNext(e.target.value)} autoFocus />
            <p className="mt-1 text-xs text-stone-500">At least 8 characters. Other browsers will be logged out.</p>
            {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
            <button className="btn-dark mt-6 w-full" disabled={busy || !next}>
              {busy ? 'Saving…' : 'Save and log in'}
            </button>
          </>
        ) : (
          <p className="mt-2 text-sm text-stone-600">This link isn't complete. Open it again from the email, or ask for a new one.</p>
        )}
        <p className="mt-4 text-center text-sm">
          <a href="/" className="text-stone-500 underline-offset-2 hover:underline">
            Back to log in
          </a>
        </p>
      </form>
    </div>
  );
}
