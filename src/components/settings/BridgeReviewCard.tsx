import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/contexts/AuthContext';
import { formatAmsterdamDate } from '@/lib/monthRange';
import { invalidateFinancialData } from '@/lib/queryKeys';
import { formatAmount } from '@/lib/utils';
import {
  listBridgeReviewQueue,
  approveBridgeCorrection,
  rejectBridgeCorrection,
  undoBridgeCorrection,
  type BridgeReviewItem,
} from '@/lib/bridgeCommands';
import type { Category } from '@/types';

/**
 * Settings card for the AI bridge review queue: unapproved corrections wait
 * here for manual approval or rejection, while chat-approved corrections are
 * auto-applied on import and appear in the applied history with 90-day undo.
 * Modelled on CategorizationReviewCard.
 */
export function BridgeReviewCard({ categories }: { categories: Category[] }) {
  const [pending, setPending] = useState<BridgeReviewItem[]>([]);
  const [stale, setStale] = useState<BridgeReviewItem[]>([]);
  const [applied, setApplied] = useState<BridgeReviewItem[]>([]);
  const [failed, setFailed] = useState<BridgeReviewItem[]>([]);
  const [showStale, setShowStale] = useState(false);
  const [showApplied, setShowApplied] = useState(false);
  const [showFailed, setShowFailed] = useState(false);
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

  const load = async (options?: { preserveError?: boolean }) => {
    setBusy(true);
    if (!options?.preserveError) setError(null);
    try {
      const [pendingRes, staleRes, appliedRes, failedRes] = await Promise.all([
        listBridgeReviewQueue({ status: 'pending', limit: 100 }),
        listBridgeReviewQueue({ status: 'stale', limit: 100 }),
        listBridgeReviewQueue({ status: 'applied', limit: 50 }),
        listBridgeReviewQueue({ status: 'failed', limit: 50 }),
      ]);
      setPending(pendingRes.data.items);
      setStale(staleRes.data.items);
      setApplied([...appliedRes.data.items].reverse());
      setFailed([...failedRes.data.items].reverse());
    } catch (err) {
      if (!options?.preserveError) {
        setError(err instanceof Error ? err.message : 'Could not load bridge review queue');
      }
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const decide = async (item: BridgeReviewItem, decision: 'approve' | 'reject' | 'dismiss') => {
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
      await load({ preserveError: true });
    } finally {
      setSaving(null);
    }
  };

  const undo = async (item: BridgeReviewItem) => {
    if (saving) return;
    setSaving(item.correctionId);
    setError(null);
    setNotice(null);
    try {
      const { data } = await undoBridgeCorrection({ correctionId: item.correctionId });
      if (data.conflict) {
        setNotice('Could not undo: this transaction was edited after the correction was applied.');
      } else {
        invalidateFinancialData(queryClient);
        setNotice('Correction undone and previous values restored.');
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not undo this correction');
      await load({ preserveError: true });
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
      const amount =
        r.amount !== undefined ? ` · ${formatAmount(r.amount, { showSign: false })}` : '';
      const linked = r.linkedTransactionId ? ' · linked to the repayment' : '';
      lines.push(`Reimbursement: mark as ${r.type}, ${r.status}${amount}${linked}`);
    }
    if (p.clearReimbursement) lines.push('Reimbursement: remove the marking');
    return lines;
  };

  const renderItem = (item: BridgeReviewItem, mode: 'pending' | 'stale' | 'applied' | 'failed') => {
    const title =
      item.transaction?.counterparty || item.transaction?.description || 'Unknown transaction';
    const dateLabel = formatAmsterdamDate(item.transaction?.date) ?? 'Unknown date';
    const approvedDate = formatAmsterdamDate(item.approval?.approvedAt);
    return (
      <div className="border-t border-rule py-3" key={item.correctionId}>
        <div className="font-medium text-textHi">
          {title}
          {item.transaction?.amount != null && <> · {formatAmount(item.transaction.amount)}</>}
        </div>
        <div className="mt-1 truncate">
          {dateLabel}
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
        {mode === 'applied' && item.approval && (
          <div className="mt-1 text-textLo">
            Auto-applied via {item.approval.approvedVia} by {item.approval.approvedBy}
            {approvedDate ? ` on ${approvedDate}` : ''}
          </div>
        )}
        {mode === 'failed' && (
          <div className="mt-1 text-red-600">Failed: {item.statusReason ?? 'Apply failed'}</div>
        )}
        {mode === 'pending' && !isReadOnly && (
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
        {mode === 'stale' && !isReadOnly && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!!saving}
              onClick={() => {
                void decide(item, 'dismiss');
              }}
              className="border border-rule px-3 py-2 disabled:opacity-40"
            >
              {saving === item.correctionId ? 'Dismissing…' : 'Dismiss'}
            </button>
          </div>
        )}
        {mode === 'applied' && !isReadOnly && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!!saving}
              onClick={() => {
                void undo(item);
              }}
              className="border border-rule px-3 py-2 disabled:opacity-40"
            >
              {saving === item.correctionId ? 'Undoing…' : 'Undo'}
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
        Corrections from your connected AI. Unapproved items wait here; items approved in chat are
        applied automatically and can be undone from history.
      </p>
      {error && (
        <p role="alert" className="mb-2 mt-2 text-red-600">
          {error}
        </p>
      )}
      {notice && <p className="mb-2 mt-2">{notice}</p>}
      {pending.map((item) => renderItem(item, 'pending'))}
      {busy && pending.length === 0 && <p className="mt-2">Loading review queue…</p>}
      {!busy && pending.length === 0 && (
        <p className="mt-2">No bridge corrections are waiting for review.</p>
      )}
      {stale.length > 0 && (
        <div className="mt-3 border-t border-rule pt-2">
          <button
            type="button"
            aria-expanded={showStale}
            onClick={() => {
              setShowStale((v) => !v);
            }}
            className="flex w-full items-center justify-between py-1 text-left font-mono text-[11px] text-textHi"
          >
            <span>STALE · {stale.length}</span>
            <span className="font-sans text-[11px] text-textLo">{showStale ? 'Hide' : 'Show'}</span>
          </button>
          {showStale && (
            <div className="opacity-80">
              <p className="mt-1">
                These transactions changed after the snapshot, so the corrections were parked
                instead of applied. A fresh snapshot lets the AI propose them again.
              </p>
              {stale.map((item) => renderItem(item, 'stale'))}
            </div>
          )}
        </div>
      )}
      {applied.length > 0 && (
        <div className="mt-3 border-t border-rule pt-2">
          <button
            type="button"
            aria-expanded={showApplied}
            onClick={() => {
              setShowApplied((v) => !v);
            }}
            className="flex w-full items-center justify-between py-1 text-left font-mono text-[11px] text-textHi"
          >
            <span>APPLIED · {applied.length}</span>
            <span className="font-sans text-[11px] text-textLo">
              {showApplied ? 'Hide' : 'Show'}
            </span>
          </button>
          {showApplied && (
            <div>
              <p className="mt-1">
                Recently applied corrections. You can undo an item within 90 days if the transaction
                has not been edited since.
              </p>
              {applied.map((item) => renderItem(item, 'applied'))}
            </div>
          )}
        </div>
      )}
      {failed.length > 0 && (
        <div className="mt-3 border-t border-rule pt-2">
          <button
            type="button"
            aria-expanded={showFailed}
            onClick={() => {
              setShowFailed((v) => !v);
            }}
            className="flex w-full items-center justify-between py-1 text-left font-mono text-[11px] text-textHi"
          >
            <span>FAILED · {failed.length}</span>
            <span className="font-sans text-[11px] text-textLo">
              {showFailed ? 'Hide' : 'Show'}
            </span>
          </button>
          {showFailed && <div>{failed.map((item) => renderItem(item, 'failed'))}</div>}
        </div>
      )}
    </div>
  );
}
