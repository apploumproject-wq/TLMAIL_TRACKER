import React, { useCallback, useEffect, useState } from 'react';
import { Database, Trash2 } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { formatNumber } from '../lib/format';
import type { DataOrigin, SystemSettings } from '../types';

interface SettingsViewProps {
  origin: DataOrigin;
  onOriginChange: (origin: DataOrigin) => void;
  onDataChanged: () => void;
}

export function SettingsView({ origin, onOriginChange, onDataChanged }: SettingsViewProps) {
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<'seed' | 'clear' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ settings: SystemSettings }>('/api/settings');
      setSettings(res.settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de charger les paramètres.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSeedDemo = async () => {
    setBusyAction('seed');
    setNotice(null);
    setError(null);
    try {
      const res = await apiRequest<{ alreadySeeded: boolean }>('/api/demo/seed', { method: 'POST' });
      setNotice(
        res.alreadySeeded
          ? 'Les données de démonstration sont déjà présentes dans leur espace isolé.'
          : 'Données de démonstration chargées (AVR PLOMBERIE & BatiNord Électricité).',
      );
      onOriginChange('demo');
      await load();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de charger les données de démonstration.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearDemo = async () => {
    setBusyAction('clear');
    setNotice(null);
    setError(null);
    try {
      await apiRequest('/api/demo/clear', { method: 'DELETE' });
      setNotice('Toutes les données de démonstration ont été supprimées. Vos données réelles sont intactes.');
      if (origin === 'demo') onOriginChange('real');
      await load();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de supprimer les données de démonstration.');
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-slate-900">Paramètres et documentation API</h2>
        <p className="text-sm text-slate-500 mt-0.5">
          Gestion de la séparation réel / démonstration, architecture de base de données et spécification des endpoints de l’agent Windows.
        </p>
      </div>

      {notice && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-sm text-emerald-800">{notice}</div>
      )}
      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>
      )}

      {/* Données réelles vs démonstration */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Séparation des données réelles et de démonstration</h3>
          <p className="text-xs text-slate-500 mt-1">
            Chaque enregistrement porte un marqueur strict <span className="font-mono">data_origin</span> (<span className="font-mono">real</span> ou <span className="font-mono">demo</span>). Les statistiques réelles ne sont jamais mélangées aux exemples.
          </p>
        </div>

        {loading || !settings ? (
          <div className="text-sm text-slate-500">Chargement des compteurs...</div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-4 border border-slate-200 rounded-lg">
              <div className="text-xs font-semibold text-slate-900">Espace Données réelles</div>
              <dl className="mt-3 grid grid-cols-2 gap-y-2 text-xs">
                <dt className="text-slate-500">Entreprises</dt>
                <dd className="text-right font-mono tabular-nums text-slate-900">{formatNumber(settings.realCounts.companies)}</dd>
                <dt className="text-slate-500">Boîtes mail</dt>
                <dd className="text-right font-mono tabular-nums text-slate-900">{formatNumber(settings.realCounts.mailboxes)}</dd>
                <dt className="text-slate-500">Messages suivis</dt>
                <dd className="text-right font-mono tabular-nums text-slate-900">{formatNumber(settings.realCounts.messages)}</dd>
                <dt className="text-slate-500">Événements</dt>
                <dd className="text-right font-mono tabular-nums text-slate-900">{formatNumber(settings.realCounts.events)}</dd>
                <dt className="text-slate-500">Agents Windows</dt>
                <dd className="text-right font-mono tabular-nums text-slate-900">{formatNumber(settings.realCounts.agents)}</dd>
              </dl>
            </div>

            <div className="p-4 border border-amber-200 bg-amber-50/40 rounded-lg flex flex-col justify-between">
              <div>
                <div className="text-xs font-semibold text-amber-900">Espace Démonstration (exemples)</div>
                <dl className="mt-3 grid grid-cols-2 gap-y-2 text-xs">
                  <dt className="text-amber-800/80">Entreprises</dt>
                  <dd className="text-right font-mono tabular-nums text-amber-950">{formatNumber(settings.demoCounts.companies)}</dd>
                  <dt className="text-amber-800/80">Boîtes mail</dt>
                  <dd className="text-right font-mono tabular-nums text-amber-950">{formatNumber(settings.demoCounts.mailboxes)}</dd>
                  <dt className="text-amber-800/80">Messages suivis</dt>
                  <dd className="text-right font-mono tabular-nums text-amber-950">{formatNumber(settings.demoCounts.messages)}</dd>
                  <dt className="text-amber-800/80">Événements</dt>
                  <dd className="text-right font-mono tabular-nums text-amber-950">{formatNumber(settings.demoCounts.events)}</dd>
                  <dt className="text-amber-800/80">Agents Windows</dt>
                  <dd className="text-right font-mono tabular-nums text-amber-950">{formatNumber(settings.demoCounts.agents)}</dd>
                </dl>
              </div>
              <div className="mt-4 pt-3 border-t border-amber-200 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handleSeedDemo()}
                  disabled={busyAction !== null}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-60 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Database className="w-3.5 h-3.5" />
                  <span>{busyAction === 'seed' ? 'Chargement...' : 'Charger l’exemple'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleClearDemo()}
                  disabled={busyAction !== null || settings.demoCounts.companies === 0}
                  className="px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 disabled:opacity-50 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Purger la démo</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Configuration technique */}
      {settings && (
        <section className="bg-white border border-slate-200 rounded-xl p-6">
          <h3 className="text-sm font-semibold text-slate-900 mb-3">Stockage & seuils serveur</h3>
          <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
            <div>
              <dt className="text-slate-500">Moteur actif</dt>
              <dd className="mt-1 font-mono font-medium text-slate-900 uppercase">{settings.databaseDriver}</dd>
            </div>
            <div>
              <dt className="text-slate-500">Seuil agent inactif</dt>
              <dd className="mt-1 font-mono tabular-nums font-medium text-slate-900">{settings.agentStaleMinutes} min</dd>
            </div>
            <div>
              <dt className="text-slate-500">Seuil données anciennes</dt>
              <dd className="mt-1 font-mono tabular-nums font-medium text-slate-900">{settings.dataStaleMinutes} min</dd>
            </div>
            <div>
              <dt className="text-slate-500">Clé d’enrôlement agent</dt>
              <dd className="mt-1 font-medium text-slate-900">
                {settings.enrollmentKeyRequired ? 'Exigée (AGENT_ENROLLMENT_KEY)' : 'Optionnelle (non définie)'}
              </dd>
            </div>
          </dl>
          <p className="mt-4 text-xs text-slate-500">
            Migration Cloudflare D1 : la couche d’accès repose sur l’interface <span className="font-mono">DatabaseAdapter</span> (<span className="font-mono">server/db/adapter.ts</span>). Un adaptateur de référence est fourni dans <span className="font-mono">server/db/d1-adapter.example.ts</span>.
          </p>
        </section>
      )}

      {/* Documentation des endpoints Agent Windows */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Référence API REST — Agent Windows</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Toutes les requêtes protégées exigent <span className="font-mono">Authorization: Bearer &lt;token&gt;</span> et optionnellement <span className="font-mono">X-Installation-Id</span>.
          </p>
        </div>
        <div className="divide-y divide-slate-100 text-xs">
          <div className="px-6 py-4">
            <div className="flex items-center gap-2 font-mono font-medium text-slate-900">
              <span className="text-blue-700">POST</span>
              <span>/api/agent/register</span>
            </div>
            <p className="text-slate-600 mt-1">
              Enregistre une installation Windows (<span className="font-mono">hostname</span>, <span className="font-mono">installationId</span>, <span className="font-mono">outlookVersion</span>) et retourne un jeton unique à stocker localement.
            </p>
          </div>
          <div className="px-6 py-4">
            <div className="flex items-center gap-2 font-mono font-medium text-slate-900">
              <span className="text-emerald-700">GET</span>
              <span>/api/agent/config</span>
            </div>
            <p className="text-slate-600 mt-1">
              Retourne la liste des adresses surveillées ainsi que les dossiers inclus (<span className="font-mono">monitoredFolders</span>) et exclus (<span className="font-mono">excludedFolders</span>).
            </p>
          </div>
          <div className="px-6 py-4">
            <div className="flex items-center gap-2 font-mono font-medium text-slate-900">
              <span className="text-blue-700">POST</span>
              <span>/api/agent/discovery</span>
            </div>
            <p className="text-slate-600 mt-1">
              Transmet les boîtes détectées dans Outlook et l’arborescence complète des dossiers. Les dossiers techniques et archives en ligne sont exclus par défaut.
            </p>
          </div>
          <div className="px-6 py-4">
            <div className="flex items-center gap-2 font-mono font-medium text-slate-900">
              <span className="text-blue-700">POST</span>
              <span>/api/agent/sync</span>
            </div>
            <p className="text-slate-600 mt-1">
              Synchronisation idempotente (clé <span className="font-mono">idempotencyKey</span>) : compteurs par dossier, nouveaux messages, déplacements explicites et messages présents (jamais de corps ni de pièces jointes).
            </p>
          </div>
          <div className="px-6 py-4">
            <div className="flex items-center gap-2 font-mono font-medium text-slate-900">
              <span className="text-emerald-700">GET</span>
              <span>/api/agent/status</span>
            </div>
            <p className="text-slate-600 mt-1">
              Vérifie l’authentification de l’agent, actualise son horodatage de contact et renvoie les seuils serveur.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
