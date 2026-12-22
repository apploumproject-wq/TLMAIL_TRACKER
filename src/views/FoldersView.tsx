import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { formatNumber, formatRelativeTime } from '../lib/format';
import type { DataOrigin, MailFolder, Mailbox } from '../types';

interface FoldersViewProps {
  origin: DataOrigin;
  initialMailboxId?: string;
  onDataChanged: () => void;
}

interface TreeNode extends MailFolder {
  children: TreeNode[];
}

function buildTree(flat: MailFolder[]): TreeNode[] {
  const map = new Map<string, TreeNode>();
  for (const item of flat) {
    map.set(item.id, { ...item, children: [] });
  }
  const roots: TreeNode[] = [];
  for (const node of map.values()) {
    if (node.parentFolderId && map.has(node.parentFolderId)) {
      map.get(node.parentFolderId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    for (const n of nodes) sortNodes(n.children);
  };
  sortNodes(roots);
  return roots;
}

export function FoldersView({ origin, initialMailboxId, onDataChanged }: FoldersViewProps) {
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [selectedMailboxId, setSelectedMailboxId] = useState<string>(initialMailboxId ?? '');
  const [folders, setFolders] = useState<MailFolder[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadMailboxes = useCallback(async () => {
    const res = await apiRequest<{ mailboxes: Mailbox[] }>(`/api/mailboxes?origin=${origin}`);
    setMailboxes(res.mailboxes);
    if (res.mailboxes.length > 0) {
      setSelectedMailboxId((prev) => {
        if (initialMailboxId && res.mailboxes.some((m) => m.id === initialMailboxId)) {
          return initialMailboxId;
        }
        if (prev && res.mailboxes.some((m) => m.id === prev)) return prev;
        return res.mailboxes[0].id;
      });
    } else {
      setSelectedMailboxId('');
    }
  }, [origin, initialMailboxId]);

  const loadFolders = useCallback(async () => {
    if (!selectedMailboxId) {
      setFolders([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ folders: MailFolder[] }>(
        `/api/folders?origin=${origin}&mailboxId=${encodeURIComponent(selectedMailboxId)}`,
      );
      setFolders(res.folders);
      setExpanded(new Set(res.folders.map((f) => f.id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur lors du chargement des dossiers.');
    } finally {
      setLoading(false);
    }
  }, [origin, selectedMailboxId]);

  useEffect(() => {
    void loadMailboxes();
  }, [loadMailboxes]);

  useEffect(() => {
    void loadFolders();
  }, [loadFolders]);

  const toggleFolder = async (folder: MailFolder) => {
    setUpdatingId(folder.id);
    setError(null);
    try {
      await apiRequest(`/api/folders/${folder.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isMonitored: !folder.isMonitored }),
      });
      setFolders((prev) =>
        prev.map((f) => (f.id === folder.id ? { ...f, isMonitored: !f.isMonitored } : f)),
      );
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de mettre à jour le dossier.');
    } finally {
      setUpdatingId(null);
    }
  };

  const handleBulkSelect = async (mode: 'business' | 'all' | 'none') => {
    if (folders.length === 0) return;
    setError(null);
    try {
      if (mode === 'all') {
        await apiRequest('/api/folders/bulk', {
          method: 'POST',
          body: JSON.stringify({ folderIds: folders.map((f) => f.id), isMonitored: true }),
        });
      } else if (mode === 'none') {
        await apiRequest('/api/folders/bulk', {
          method: 'POST',
          body: JSON.stringify({ folderIds: folders.map((f) => f.id), isMonitored: false }),
        });
      } else {
        const enableIds = folders.filter((f) => !f.isTechnical && !f.isArchive).map((f) => f.id);
        const disableIds = folders.filter((f) => f.isTechnical || f.isArchive).map((f) => f.id);
        if (enableIds.length > 0) {
          await apiRequest('/api/folders/bulk', {
            method: 'POST',
            body: JSON.stringify({ folderIds: enableIds, isMonitored: true }),
          });
        }
        if (disableIds.length > 0) {
          await apiRequest('/api/folders/bulk', {
            method: 'POST',
            body: JSON.stringify({ folderIds: disableIds, isMonitored: false }),
          });
        }
      }
      await loadFolders();
      onDataChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action groupée impossible.');
    }
  };

  const tree = useMemo(() => buildTree(folders), [folders]);
  const monitoredCount = folders.filter((f) => f.isMonitored).length;
  const monitoredMessages = folders
    .filter((f) => f.isMonitored)
    .reduce((sum, f) => sum + f.currentMessageCount, 0);

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderNode = (node: TreeNode, level: number): React.ReactNode => {
    const hasChildren = node.children.length > 0;
    const isExpanded = expanded.has(node.id);
    const isBusy = updatingId === node.id;

    return (
      <React.Fragment key={node.id}>
        <div
          className={`flex items-center justify-between gap-3 px-4 py-2.5 border-b border-slate-100 hover:bg-slate-50 transition-colors ${
            !node.isMonitored ? 'bg-slate-50/50' : ''
          }`}
          style={{ paddingLeft: `${16 + level * 24}px` }}
        >
          <div className="flex items-center gap-2 min-w-0">
            {hasChildren ? (
              <button
                type="button"
                onClick={() => toggleExpand(node.id)}
                aria-label={isExpanded ? 'Réduire' : 'Déplier'}
                className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              </button>
            ) : (
              <span className="w-5 inline-block shrink-0" />
            )}

            <input
              type="checkbox"
              id={`fld-${node.id}`}
              checked={node.isMonitored}
              disabled={isBusy}
              onChange={() => void toggleFolder(node)}
              className="w-4 h-4 rounded border-slate-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
            />

            {hasChildren && isExpanded ? (
              <FolderOpen className={`w-4 h-4 shrink-0 ${node.isMonitored ? 'text-blue-700' : 'text-slate-400'}`} />
            ) : (
              <Folder className={`w-4 h-4 shrink-0 ${node.isMonitored ? 'text-blue-600' : 'text-slate-400'}`} />
            )}

            <label
              htmlFor={`fld-${node.id}`}
              className={`text-sm truncate cursor-pointer ${
                node.isMonitored ? 'font-medium text-slate-900' : 'text-slate-500'
              }`}
            >
              {node.name}
            </label>

            {node.isArchive && (
              <span className="text-xs text-amber-700 whitespace-nowrap shrink-0">· Archive en ligne</span>
            )}
            {node.isTechnical && (
              <span className="text-xs text-slate-400 whitespace-nowrap shrink-0">· Dossier technique</span>
            )}
          </div>

          <div className="flex items-center gap-4 text-xs shrink-0">
            <span className="hidden sm:inline text-slate-400">
              {formatRelativeTime(node.lastCountedAt)}
            </span>
            <span
              className={`font-mono tabular-nums w-16 text-right ${
                node.isMonitored ? 'text-slate-900 font-medium' : 'text-slate-400'
              }`}
            >
              {formatNumber(node.currentMessageCount)}
            </span>
          </div>
        </div>
        {hasChildren && isExpanded && node.children.map((child) => renderNode(child, level + 1))}
      </React.Fragment>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Arborescence et dossiers surveillés</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Cochez ou décochez chaque dossier indépendamment. Les dossiers non sélectionnés sont exclus des statistiques métier.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedMailboxId}
            onChange={(e) => setSelectedMailboxId(e.target.value)}
            aria-label="Sélectionner une boîte mail"
            className="h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            {mailboxes.length === 0 && <option value="">Aucune boîte disponible</option>}
            {mailboxes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.email} ({m.companyName})
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>
      )}

      {selectedMailboxId && folders.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl px-5 py-3 text-xs">
          <div className="text-slate-600 tabular-nums">
            <strong className="text-slate-900">{monitoredCount}</strong> dossiers surveillés sur {folders.length}
            <span className="mx-2 text-slate-300" aria-hidden="true">·</span>
            <strong className="text-slate-900">{formatNumber(monitoredMessages)}</strong> messages inclus dans les statistiques
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleBulkSelect('business')}
              className="px-2.5 py-1.5 font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
            >
              Sélection par défaut (hors tech./archives)
            </button>
            <button
              type="button"
              onClick={() => void handleBulkSelect('all')}
              className="px-2.5 py-1.5 font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
            >
              Tout cocher
            </button>
            <button
              type="button"
              onClick={() => void handleBulkSelect('none')}
              className="px-2.5 py-1.5 font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
            >
              Tout décocher
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-500">
          Chargement de l’arborescence...
        </div>
      ) : !selectedMailboxId ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-sm text-slate-500">
          Ajoutez d’abord une boîte mail pour configurer ses dossiers surveillés.
        </div>
      ) : folders.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
          <p className="text-sm font-medium text-slate-900">Aucun dossier remonté pour cette boîte</p>
          <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
            Dès que l’agent Windows appelle <span className="font-mono">POST /api/agent/discovery</span>, l’arborescence Outlook complète apparaîtra ici avec exclusion automatique des dossiers techniques et archives en ligne.
          </p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Dossier Outlook</span>
            <span className="flex items-center gap-4">
              <span className="hidden sm:inline">Dernier comptage</span>
              <span className="w-16 text-right">Messages</span>
            </span>
          </div>
          <div>{tree.map((node) => renderNode(node, 0))}</div>
        </div>
      )}
    </div>
  );
}
