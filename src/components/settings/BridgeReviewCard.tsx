import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/contexts/AuthContext';
import { invalidateFinancialData } from '@/lib/queryKeys';
import { formatAmount } from '@/lib/utils';
import {
  listBridgeReviewQueue,
  approveBridgeCorrection,
  rejectBridgeCorrection,
  type BridgeReviewItem,
} from '@/lib/bridgeCommands';
import type { Category } from '@/types';

/**
 * Settings card for the AI bridge review queue: corrections an external AI
 * proposed via the Drive bridge (see docs/AI_BRIDGE.md). Importing only
 * queues items — each one is applied or discarded here, by hand, through
 * the bridgeCommands callables. Modelled on CategorizationReviewCard.
 */
export function BridgeReviewCard({ categories }: { categories: Category[] }) {
  const [pending, setPending] = useState<BridgeReviewItem[]>([]);
  const [stale, setStale] = useState<BridgeReviewItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { isReadOnly } = useAuth();
  const queryClient = useQueryClient();

  const categoryName = (id: string | null | undefined): string => {
    if (!id) return 'Uncategorized';
    return categories.find((c) => c.id === id)?.name ?? id;
  };

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const [pendingRes, staleRes] = await Promise.all([
        listBridgeReviewQueue({ status: 'pending', limit: 100 }),
        listBridgeReviewQueue({ status: 'stale', limit: 100 }),
      ]);
      setPending(pendingRes.data.items);
      setStale(staleRes.data.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load bridge review queue');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const decide = async (item: BridgeReviewItem, decision: 'approve' | 'reject') => {
    if (saving) return;
    setSaving(item.correctionId);
    setError(null);
    setNotice(null);
    try {
      if (decision === 'approve') {
        const { data } = await approveBridgeCorrection({ correctionId: item.correctionId });
        if (data.status === 'stale') {
          setNotice(
            'That transaction changed since the snapshot, so the correction was parked as stale instead of applied.'
          );
        }
        invalidateFinancialData(queryClient);
      } else {
        await rejectBridgeCorrection({ correctionId: item.correctionId });
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your decision');
    } finally {
      setSaving(null);
    }
  };

  const proposalLines = (item: BridgeReviewItem): string[] => {
    const p = item.proposed;
    const lines: string[] = [];
    if (p.setCategoryId !== undefined) {
      lines.push(
        `Category: ${categoryName(item.transaction?.categoryId)} → ${
          p.setCategoryId ? categoryName(p.setCategoryId) : 'clear category'
        }`
      );
    }
    if (p.setSplits !== undefined) {
      const parts = p.setSplits
        .map((s) => `${formatAmount(s.amount, { showSign: false })} ${categoryName(s.categoryId)}`)
        .join(' · ');
      lines.push(`Split into ${p.setSplits.length}: ${parts}`);
    }
    const tagBits = [
      ...(p.addTags ?? []).map((t) => `+${t}`),
      ...(p.removeTags ?? []).map((t) => `−${t}`),
    ];
    if (tagBits.length > 0) lines.push(`Tags: ${tagBits.join(' ')}`);
    if (p.setNote !== undefined) {
      lines.push(
        p.setNote === null
          ? 'Note: clear'
          : `Note: “${p.setNote.length > 80 ? `${p.setNote.slice(0, 80)}…` : p.setNote}”`
      );
    }
    if (p.setReimbursement !== undefined) {
      const r = p.setReimbursement;
      const amount = r.amount !== undefined ? ` · ${formatAmount(r.amount, { showSign: false })}` : '';
      const linked = r.linkedTransactionId ? ' · linked to the repayment' : '';
      lines.push(`Reimbursement: mark as ${r.type}, ${r.status}${amount}${linked}`);
    }
    if (p.clearReimbursement) lines.push('Reimbursement: remove the marking');
    return lines;
  };

  const renderItem = (item: BridgeReviewItem, actionable: boolean) => {
    const title =
      item.transaction?.counterparty || item.transaction?.description || 'Unknown transaction';
    return (
      <div className="border-t border-rule py-3" key={item.correctionId}>
        <div className="font-medium text-textHi">
          {title}
          {item.transaction?.amount != null && (
            <> · {formatAmount(item.transaction.amount)}</>
          )}
        </div>
        <div className="mt-1 truncate">
          {item.transaction?.date?.slice(0, 10) ?? 'Unknown date'}
          {item.transaction?.description && item.transaction.description !== title && (
            <> · {item.transaction.description}</>
          )}
        </div>
        {proposalLines(item).map((line) => (
          <div className="mt-1" key={line}>
            {line}
          </div>
        ))}
        <div className="mt-1 text-textLo">
          {item.reason} · confidence {Math.round(item.confidence * 100)}%
          {item.createdBy ? ` · proposed by ${item.createdBy}` : ''}
        </div>
        {actionable && !isReadOnly && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!!saving}
              onClick={() => {
                void decide(item, 'approve');
              }}
              className="border border-accent px-3 py-2 disabled:opacity-40"
            >
              {saving === item.correctionId ? 'Saving…' : 'Approve'}
            </button>
            <button
              type="button"
              disabled={!!saving}
              onClick={() => {
                void decide(item, 'reject');
              }}
              className="border border-rule px-3 py-2 disabled:opacity-40"
            >
              Reject
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="border border-rule bg-surface p-4 text-[12px] text-textMid">
      <div className="font-mono text-[11px] text-textHi">BRIDGE REVIEW · {pending.length}</div>
      <p className="mt-2">
        Corrections proposed by your connected AI through the Drive bridge. Nothing is applied
        until you approve it here.
      </p>
      {error && (
        <p role="alert" className="mb-2 text-red-600">
          {error}
        </p>
      )}
      {notice && <p className="mb-2">{notice}</p>}
      {pending.map((item) => renderItem(item, true))}
      {busy && pending.length === 0 && <p>Loading review queue…</p>}
      {!busy && pending.length === 0 && <p>No bridge corrections are waiting for review.</p>}
      {stale.length > 0 && (
        <div className="mt-2 opacity-70">
          <div className="font-mono text-[11px] text-textHi">STALE · {stale.length}</div>
          <p className="mt-2">
            These transactions changed after the snapshot the AI worked from, so the corrections
            were parked instead of applied. A fresh snapshot lets the AI propose them again.
          </p>
          {stale.map((item) => renderItem(item, false))}
        </div>
      )}
    </div>
  );
}
