import React, { useCallback, useEffect, useState } from 'react';
import { FolderTree, Plus, Trash2, X } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { DETECTION_STATUS_LABELS, formatDateTime, formatNumber, formatRelativeTime } from '../lib/format';
import type { Company, DataOrigin, Mailbox } from '../types';

interface MailboxesViewProps {
  origin: DataOrigin;
  onDataChanged: () => void;
  onOpenFolders: (mailboxId: string) => void;
}

export function MailboxesView({ origin, onDataChanged, onOpenFolders }: MailboxesViewProps) {
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterCompany, setFilterCompany] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [companyId, setCompanyId] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [mbRes, coRes] = await Promise.all([
        apiRequest<{ mailboxes: Mailbox[] }>(`/api/mailboxes?origin=${origin}`),
        apiRequest<{ companies: Company[] }>(`/api/companies?origin=${origin}`),
      ]);
      setMailboxes(mbRes.mailboxes);
      setCompanies(coRes.companies);
      if (coRes.companies.length > 0 && !companyId) {
        setCompanyId(coRes.companies[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur de chargement.');
    } finally {
      setLoading(false);
    }
  }, [origin, companyId]);

  useEffect(() => {
    void load();
  }, [origin]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFormError(null);
    try {
      await apiRequest('/api/mailboxes', {
        method: 'POST',
        body: JSON.stringify({
          origin,
          companyId,
          email,
          displayName: displayName || null,
          monitoringEnabled: true,
        }),
      });
      setModalOpen(false);
      setEmail('');
      setDisplayName('');
      await load();
      onDataChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Impossible d’ajouter la boîte mail.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleMonitoring = async (mb: Mailbox) => {
    try {
      await apiRequest(`/api/mailboxes/${mb.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ monitoringEnabled: !mb.monitoringEnabled }),
      });
      await load();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Mise à jour impossible.');
    }
  };

  const handleDelete = async (mb: Mailbox) => {
    try {
      await apiRequest(`/api/mailboxes/${mb.id}`, { method: 'DELETE' });
      await load();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Suppression impossible.');
    }
  };

  const visible = filterCompany
    ? mailboxes.filter((m) => m.companyId === filterCompany)
    : mailboxes;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Boîtes mail surveillées</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Enregistrez les adresses professionnelles manuellement. Aucune connexion Microsoft n’est demandée : l’agent Windows les détecte automatiquement dans Outlook Classic.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <select
            value={filterCompany}
            onChange={(e) => setFilterCompany(e.target.value)}
            aria-label="Filtrer par entreprise"
            className="h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="">Toutes les entreprises</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={companies.length === 0}
            onClick={() => {
              setFormError(null);
              if (companies.length > 0) setCompanyId(companies[0].id);
              setModalOpen(true);
            }}
            className="h-9 px-4 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Ajouter une boîte</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>
      )}

      {companies.length === 0 && !loading && (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-600">
          Créez d’abord une entreprise dans la section <strong>Entreprises</strong> avant d’ajouter des adresses e-mail.
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-500">
          Chargement des boîtes mail...
        </div>
      ) : visible.length === 0 ? (
        companies.length > 0 && (
          <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-sm text-slate-500">
            Aucune boîte mail enregistrée pour ce filtre.
          </div>
        )
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500">
                <tr>
                  <th className="text-left font-medium px-5 py-3">Adresse e-mail</th>
                  <th className="text-left font-medium px-3 py-3">Entreprise</th>
                  <th className="text-left font-medium px-3 py-3">Détection</th>
                  <th className="text-left font-medium px-3 py-3">Dernière sync</th>
                  <th className="text-right font-medium px-3 py-3">Messages</th>
                  <th className="text-right font-medium px-3 py-3">Dossiers</th>
                  <th className="text-left font-medium px-3 py-3">Surveillance</th>
                  <th className="text-right font-medium px-5 py-3">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visible.map((mb) => (
                  <tr key={mb.id} className="hover:bg-slate-50">
                    <td className="px-5 py-3.5">
                      <div className="font-mono text-xs font-medium text-slate-900">{mb.email}</div>
                      {mb.displayName && (
                        <div className="text-xs text-slate-500 mt-0.5">{mb.displayName}</div>
                      )}
                    </td>
                    <td className="px-3 py-3.5 text-xs text-slate-700">{mb.companyName}</td>
                    <td className="px-3 py-3.5 text-xs">
                      <span
                        className={
                          mb.detectionStatus === 'detected'
                            ? 'text-emerald-700 font-medium'
                            : mb.detectionStatus === 'missing'
                              ? 'text-red-700 font-medium'
                              : 'text-slate-500'
                        }
                      >
                        {DETECTION_STATUS_LABELS[mb.detectionStatus]}
                      </span>
                    </td>
                    <td
                      className={`px-3 py-3.5 text-xs whitespace-nowrap ${
                        mb.isStale && mb.detectionStatus === 'detected' ? 'text-amber-700 font-medium' : 'text-slate-500'
                      }`}
                      title={formatDateTime(mb.lastSyncAt)}
                    >
                      {formatRelativeTime(mb.lastSyncAt)}
                      {mb.isStale && mb.detectionStatus === 'detected' ? ' (ancienne)' : ''}
                    </td>
                    <td className="px-3 py-3.5 text-right font-mono tabular-nums text-slate-900">
                      {formatNumber(mb.totalMessages)}
                    </td>
                    <td className="px-3 py-3.5 text-right font-mono tabular-nums text-xs text-slate-600">
                      {mb.monitoredFolderCount} / {mb.detectedFolderCount}
                    </td>
                    <td className="px-3 py-3.5">
                      <button
                        type="button"
                        onClick={() => void handleToggleMonitoring(mb)}
                        className={`text-xs font-medium underline-offset-2 hover:underline cursor-pointer ${
                          mb.monitoringEnabled ? 'text-blue-700' : 'text-slate-500'
                        }`}
                      >
                        {mb.monitoringEnabled ? 'Activée' : 'En pause'}
                      </button>
                    </td>
                    <td className="px-5 py-3.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenFolders(mb.id)}
                          title="Configurer les dossiers"
                          className="p-1.5 text-slate-500 hover:text-blue-700 hover:bg-blue-50 rounded-md cursor-pointer"
                        >
                          <FolderTree className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDelete(mb)}
                          title="Supprimer la boîte"
                          className="p-1.5 text-slate-500 hover:text-red-700 hover:bg-red-50 rounded-md cursor-pointer"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">Ajouter une boîte mail</h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreate} className="p-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Entreprise associée *</label>
                <select
                  required
                  value={companyId}
                  onChange={(e) => setCompanyId(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Adresse e-mail professionnelle *</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="contact@avrplomberie.fr"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Libellé interne</label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Ex. Contact principal"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              {formError && (
                <div className="p-2.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg">
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-60 cursor-pointer"
                >
                  {saving ? 'Ajout...' : 'Ajouter'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
