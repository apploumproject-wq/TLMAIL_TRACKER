import React, { useCallback, useEffect, useState } from 'react';
import { Copy, KeyRound, Plus, ShieldOff, X } from 'lucide-react';
import { apiRequest } from '../lib/api';
import {
  AGENT_STATUS_LABELS,
  agentStatusColorClass,
  formatDateTime,
  formatRelativeTime,
} from '../lib/format';
import type { AgentRecord, DataOrigin, SyncRunRecord } from '../types';

interface AgentsViewProps {
  origin: DataOrigin;
  onDataChanged: () => void;
}

export function AgentsView({ origin, onDataChanged }: AgentsViewProps) {
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [syncRuns, setSyncRuns] = useState<SyncRunRecord[]>([]);
  const [staleMinutes, setStaleMinutes] = useState(60);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [hostname, setHostname] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [windowsUser, setWindowsUser] = useState('');
  const [outlookVersion, setOutlookVersion] = useState('');
  const [saving, setSaving] = useState(false);

  const [revealedToken, setRevealedToken] = useState<{
    installationId: string;
    token: string;
    label: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [agRes, runRes] = await Promise.all([
        apiRequest<{ agents: AgentRecord[]; staleMinutes: number }>(`/api/agents?origin=${origin}`),
        apiRequest<{ syncRuns: SyncRunRecord[] }>(`/api/sync-runs?origin=${origin}&limit=20`),
      ]);
      setAgents(agRes.agents);
      setStaleMinutes(agRes.staleMinutes);
      setSyncRuns(runRes.syncRuns);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur lors du chargement des agents.');
    } finally {
      setLoading(false);
    }
  }, [origin]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreateAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await apiRequest<{ agent: AgentRecord; token: string }>('/api/agents', {
        method: 'POST',
        body: JSON.stringify({ hostname, displayName, windowsUser, outlookVersion }),
      });
      setCreateOpen(false);
      setHostname('');
      setDisplayName('');
      setWindowsUser('');
      setOutlookVersion('');
      setRevealedToken({
        installationId: res.agent.installationId,
        token: res.token,
        label: res.agent.displayName,
      });
      await load();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de créer l’agent.');
    } finally {
      setSaving(false);
    }
  };

  const handleRotateToken = async (agent: AgentRecord) => {
    setError(null);
    try {
      const res = await apiRequest<{ token: string }>(`/api/agents/${agent.id}/rotate-token`, {
        method: 'POST',
      });
      setRevealedToken({
        installationId: agent.installationId,
        token: res.token,
        label: agent.displayName,
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de régénérer le jeton.');
    }
  };

  const handleRevoke = async (agent: AgentRecord) => {
    setError(null);
    try {
      await apiRequest(`/api/agents/${agent.id}/revoke`, { method: 'POST' });
      await load();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de révoquer l’agent.');
    }
  };

  const copyToken = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Agents Windows (Outlook Classic)</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Chaque poste dispose d’un identifiant d’installation unique et d’un jeton stocké sous forme d’empreinte. Seuil d’inactivité : {staleMinutes} minutes.
          </p>
        </div>
        {origin === 'real' && (
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="h-9 px-4 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Pré-enregistrer un agent</span>
          </button>
        )}
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>
      )}

      {loading ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-500">
          Chargement des agents...
        </div>
      ) : agents.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
          <p className="text-sm font-medium text-slate-900">Aucun agent Windows enregistré</p>
          <p className="text-xs text-slate-500 mt-1 max-w-lg mx-auto">
            Créez un agent ici pour obtenir immédiatement un identifiant d’installation et un jeton d’API, ou appelez directement{' '}
            <span className="font-mono">POST /api/agent/register</span> depuis votre installeur Windows.
          </p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500">
                <tr>
                  <th className="text-left font-medium px-5 py-3">Poste / Libellé</th>
                  <th className="text-left font-medium px-3 py-3">Identifiant d’installation</th>
                  <th className="text-left font-medium px-3 py-3">Environnement</th>
                  <th className="text-left font-medium px-3 py-3">Statut</th>
                  <th className="text-left font-medium px-3 py-3">Dernière sync</th>
                  <th className="text-right font-medium px-3 py-3">Boîtes / Syncs</th>
                  {origin === 'real' && <th className="text-right font-medium px-5 py-3">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {agents.map((ag) => (
                  <tr key={ag.id} className="hover:bg-slate-50">
                    <td className="px-5 py-3.5">
                      <div className="font-medium text-slate-900">{ag.displayName}</div>
                      <div className="text-xs font-mono text-slate-500">{ag.hostname}</div>
                    </td>
                    <td className="px-3 py-3.5 font-mono text-xs text-slate-600">{ag.installationId}</td>
                    <td className="px-3 py-3.5 text-xs text-slate-600">
                      <div>{ag.outlookVersion || 'Outlook Classic'}</div>
                      <div className="text-slate-400">
                        {[ag.windowsUser, ag.agentVersion ? `Agent ${ag.agentVersion}` : null]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </div>
                    </td>
                    <td className="px-3 py-3.5 text-xs font-medium whitespace-nowrap">
                      <span className={agentStatusColorClass(ag.computedStatus)}>
                        {AGENT_STATUS_LABELS[ag.computedStatus]}
                      </span>
                    </td>
                    <td
                      className="px-3 py-3.5 text-xs text-slate-500 whitespace-nowrap"
                      title={formatDateTime(ag.lastSyncAt)}
                    >
                      {formatRelativeTime(ag.lastSyncAt)}
                    </td>
                    <td className="px-3 py-3.5 text-right font-mono text-xs tabular-nums text-slate-700">
                      {ag.detectedMailboxCount} / {ag.totalSyncCount}
                    </td>
                    {origin === 'real' && (
                      <td className="px-5 py-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleRotateToken(ag)}
                            title="Régénérer le jeton d’accès"
                            className="p-1.5 text-slate-500 hover:text-blue-700 hover:bg-blue-50 rounded-md cursor-pointer"
                          >
                            <KeyRound className="w-4 h-4" />
                          </button>
                          {ag.status !== 'revoked' && (
                            <button
                              type="button"
                              onClick={() => void handleRevoke(ag)}
                              title="Révoquer l’agent"
                              className="p-1.5 text-slate-500 hover:text-red-700 hover:bg-red-50 rounded-md cursor-pointer"
                            >
                              <ShieldOff className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Historique récent des synchronisations (avec clé d'idempotence) */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Dernières synchronisations reçues</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Les renvois répétés portant la même clé d’idempotence sont ignorés pour éviter tout doublon.
          </p>
        </div>
        {syncRuns.length === 0 ? (
          <div className="p-6 text-sm text-slate-500">Aucune synchronisation enregistrée.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                <tr>
                  <th className="text-left font-medium px-5 py-2.5">Date</th>
                  <th className="text-left font-medium px-3 py-2.5">Agent</th>
                  <th className="text-left font-medium px-3 py-2.5">Boîte mail</th>
                  <th className="text-right font-medium px-3 py-2.5">Dossiers</th>
                  <th className="text-right font-medium px-3 py-2.5">Nouveaux</th>
                  <th className="text-right font-medium px-3 py-2.5">Déplacés</th>
                  <th className="text-left font-medium px-5 py-2.5">Clé d’idempotence</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {syncRuns.map((run) => (
                  <tr key={run.id} className="hover:bg-slate-50">
                    <td className="px-5 py-2.5 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                      {formatDateTime(run.syncedAt)}
                    </td>
                    <td className="px-3 py-2.5 text-slate-800">{run.agentName}</td>
                    <td className="px-3 py-2.5 font-mono text-slate-700">{run.mailboxEmail}</td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{run.foldersUpdatedCount}</td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{run.newMessagesCount}</td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">{run.movedMessagesCount}</td>
                    <td className="px-5 py-2.5 font-mono text-slate-400 truncate max-w-[180px]">{run.idempotencyKey}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Modale création agent */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">Enregistrer un agent Windows</h3>
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateAgent} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Nom de la machine (hostname) *</label>
                <input
                  type="text"
                  required
                  value={hostname}
                  onChange={(e) => setHostname(e.target.value)}
                  placeholder="PC-ACCUEIL-01"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Libellé lisible</label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Poste Accueil AVR"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Session Windows</label>
                  <input
                    type="text"
                    value={windowsUser}
                    onChange={(e) => setWindowsUser(e.target.value)}
                    placeholder="s.martin"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Version Outlook</label>
                  <input
                    type="text"
                    value={outlookVersion}
                    onChange={(e) => setOutlookVersion(e.target.value)}
                    placeholder="Outlook 365"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 rounded-lg cursor-pointer"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-60 cursor-pointer"
                >
                  {saving ? 'Génération...' : 'Créer et générer le jeton'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modale d'affichage unique du jeton agent */}
      {revealedToken && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <h3 className="text-base font-semibold text-slate-900">
              Identifiants générés pour « {revealedToken.label} »
            </h3>
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
              Copiez ce jeton maintenant : seule son empreinte chiffrée est conservée dans la base de données. Il ne sera plus jamais affiché.
            </p>
            <div className="space-y-3 text-xs">
              <div>
                <div className="text-slate-500 mb-1">X-Installation-Id</div>
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg font-mono text-slate-900 break-all">
                  {revealedToken.installationId}
                </div>
              </div>
              <div>
                <div className="text-slate-500 mb-1">Jeton Bearer (Authorization)</div>
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg font-mono text-slate-900 break-all">
                  {revealedToken.token}
                </div>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => void copyToken(revealedToken.token)}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center gap-2 cursor-pointer"
              >
                <Copy className="w-4 h-4" />
                <span>{copied ? 'Copié' : 'Copier le jeton'}</span>
              </button>
              <button
                type="button"
                onClick={() => setRevealedToken(null)}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg cursor-pointer"
              >
                Fermer
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
