import React, { useState } from 'react';
import { Lock, MailCheck, ShieldCheck } from 'lucide-react';
import { apiRequest, setSessionToken } from '../lib/api';
import type { UserSummary } from '../types';

interface AuthGateProps {
  needsSetup: boolean;
  onAuthenticated: (user: UserSummary) => void;
}

export function AuthGate({ needsSetup, onAuthenticated }: AuthGateProps) {
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsSetup) {
      if (password.length < 8) {
        setError('Le mot de passe doit contenir au moins 8 caractères.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Les mots de passe ne correspondent pas.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const payload = needsSetup
        ? { email, displayName, password }
        : { email, password };
      const res = await apiRequest<{ token: string; user: UserSummary }>(endpoint, {
        method: 'POST',
        headers: needsSetup && setupKey.trim()
          ? { 'X-Initial-Setup-Key': setupKey.trim() }
          : undefined,
        body: JSON.stringify(payload),
      });
      setSessionToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur d’authentification.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col lg:flex-row items-stretch">
      <div className="lg:w-5/12 bg-slate-900 text-slate-100 p-8 lg:p-14 flex flex-col justify-between">
        <div>
          <div className="flex items-center gap-3 text-white">
            <MailCheck className="w-6 h-6 text-blue-400 shrink-0" />
            <span className="text-xl font-semibold tracking-tight">TLMail Tracking</span>
          </div>
          <h1 className="mt-10 text-3xl font-semibold tracking-tight text-white leading-tight [text-wrap:balance]">
            Suivi centralisé des flux de messagerie Outlook Classic.
          </h1>
          <p className="mt-4 text-sm text-slate-300 leading-relaxed max-w-md">
            Centralisez les volumes de courriers et les déplacements entre dossiers par entreprise cliente,
            sans lire le contenu des messages ni demander de connexion Microsoft.
          </p>
        </div>

        <div className="mt-12 pt-8 border-t border-slate-800 space-y-3 text-xs text-slate-300">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
            <span>Aucun corps de message ni pièce jointe n’est transmis ou conservé.</span>
          </div>
          <div className="flex items-start gap-2.5">
            <Lock className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
            <span>Stockage centralisé des métadonnées de flux, sans lecture du contenu des e-mails.</span>
          </div>
        </div>
      </div>

      <div className="flex-1 flex items-center justify-center p-6 lg:p-14">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8">
          <div className="mb-6">
            <p className="text-xs font-medium text-blue-700">
              {needsSetup ? 'Initialisation sécurisée' : 'Accès gestionnaire'}
            </p>
            <h2 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
              {needsSetup ? 'Créer le compte administrateur' : 'Connexion'}
            </h2>
            <p className="mt-1.5 text-sm text-slate-500">
              {needsSetup
                ? 'Ce formulaire est affiché une seule fois pour initialiser l’accès administrateur de votre instance.'
                : 'Connectez-vous pour gérer vos entreprises, boîtes mail et agents Windows.'}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            {needsSetup && (
              <div>
                <label htmlFor="displayName" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Nom complet
                </label>
                <input
                  id="displayName"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Ex. Camille Dupont"
                  className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
              </div>
            )}

            <div>
              <label htmlFor="email" className="block text-xs font-medium text-slate-700 mb-1.5">
                Adresse e-mail
              </label>
              <input
                id="email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@votre-entreprise.fr"
                className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
              />
            </div>

            <div>
              <label htmlFor="password" className="block text-xs font-medium text-slate-700 mb-1.5">
                Mot de passe
              </label>
              <input
                id="password"
                type="password"
                required
                autoComplete={needsSetup ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={needsSetup ? 'Minimum 8 caractères' : '••••••••'}
                className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
              />
            </div>

            {needsSetup && (
              <div>
                <label htmlFor="setupKey" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Clé d’initialisation Cloudflare
                </label>
                <input
                  id="setupKey"
                  type="password"
                  autoComplete="off"
                  value={setupKey}
                  onChange={(e) => setSetupKey(e.target.value)}
                  placeholder="Clé définie dans les secrets du Worker"
                  className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
                <p className="mt-1 text-xs text-slate-500">
                  Obligatoire sur Cloudflare ; laissez vide pour une installation locale.
                </p>
              </div>
            )}

            {needsSetup && (
              <div>
                <label htmlFor="confirmPassword" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Confirmer le mot de passe
                </label>
                <input
                  id="confirmPassword"
                  type="password"
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Répétez le mot de passe"
                  className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
              </div>
            )}

            {error && (
              <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700" role="alert">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 px-4 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-lg transition-colors cursor-pointer"
            >
              {submitting
                ? 'Traitement...'
                : needsSetup
                  ? 'Initialiser TLMail Tracking'
                  : 'Se connecter'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
