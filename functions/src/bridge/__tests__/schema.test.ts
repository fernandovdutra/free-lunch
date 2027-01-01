import { describe, it, expect } from 'vitest';
import { parseCorrectionsFile } from '../schema.js';

const validCorrection = {
  correctionId: '2026-12-31-001',
  transactionId: 'txn-1',
  expectedUpdatedAt: '2026-12-30T17:02:11.000Z',
  setCategoryId: 'groceries',
  reason: 'Counterparty is a supermarket',
  confidence: 0.9,
};

function fileWith(corrections: unknown[]) {
  return {
    schemaVersion: 1,
    kind: 'free-lunch-corrections',
    forSnapshot: '2026-12-31',
    createdBy: 'external-ai-review',
    corrections,
  };
}

describe('parseCorrectionsFile', () => {
  it('accepts a well-formed file', () => {
    const result = parseCorrectionsFile(fileWith([validCorrection]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.file.corrections).toHaveLength(1);
      expect(result.file.corrections[0].setCategoryId).toBe('groceries');
    }
  });

  it('accepts clear-category (null), splits, tags and note changes', () => {
    const result = parseCorrectionsFile(
      fileWith([
        { ...validCorrection, correctionId: 'a-1', setCategoryId: null },
        {
          ...validCorrection,
          correctionId: 'a-2',
          setCategoryId: undefined,
          setSplits: [
            { amount: 30, categoryId: 'groceries' },
            { amount: 25.5, categoryId: 'household', note: 'cleaning' },
          ],
        },
        {
          ...validCorrection,
          correctionId: 'a-3',
          setCategoryId: undefined,
          addTags: ['work-lunch'],
          removeTags: ['misc'],
          setNote: null,
        },
      ])
    );
    expect(result.ok).toBe(true);
  });

  it('rejects a wrong schema version or kind', () => {
    expect(parseCorrectionsFile({ ...fileWith([validCorrection]), schemaVersion: 2 }).ok).toBe(false);
    expect(parseCorrectionsFile({ ...fileWith([validCorrection]), kind: 'other' }).ok).toBe(false);
  });

  it('rejects a correction that proposes no change', () => {
    const { setCategoryId: _dropped, ...noChange } = validCorrection;
    const result = parseCorrectionsFile(fileWith([noChange]));
    expect(result.ok).toBe(false);
  });

  it('rejects out-of-range confidence and bad ids', () => {
    expect(parseCorrectionsFile(fileWith([{ ...validCorrection, confidence: 1.5 }])).ok).toBe(false);
    expect(parseCorrectionsFile(fileWith([{ ...validCorrection, correctionId: 'bad id!' }])).ok).toBe(false);
    expect(parseCorrectionsFile(fileWith([{ ...validCorrection, expectedUpdatedAt: 'yesterday' }])).ok).toBe(false);
  });

  it('rejects negative split amounts and single-row splits', () => {
    const bad = {
      ...validCorrection,
      setCategoryId: undefined,
      setSplits: [
        { amount: -30, categoryId: 'groceries' },
        { amount: 85.5, categoryId: 'household' },
      ],
    };
    expect(parseCorrectionsFile(fileWith([bad])).ok).toBe(false);
    const single = {
      ...validCorrection,
      setCategoryId: undefined,
      setSplits: [{ amount: 55.5, categoryId: 'groceries' }],
    };
    expect(parseCorrectionsFile(fileWith([single])).ok).toBe(false);
  });

  it('rejects non-object payloads', () => {
    expect(parseCorrectionsFile(null).ok).toBe(false);
    expect(parseCorrectionsFile('nope').ok).toBe(false);
    expect(parseCorrectionsFile([1, 2]).ok).toBe(false);
  });

  it('accepts reimbursement corrections (set and clear)', () => {
    const result = parseCorrectionsFile(
      fileWith([
        {
          ...validCorrection,
          correctionId: 'r-1',
          setCategoryId: undefined,
          setReimbursement: { type: 'work', status: 'pending' },
        },
        {
          ...validCorrection,
          correctionId: 'r-2',
          setCategoryId: undefined,
          setReimbursement: {
            type: 'personal',
            status: 'cleared',
            amount: 40,
            linkedTransactionId: 'txn-9',
            note: 'Repaid by employer',
          },
        },
        {
          ...validCorrection,
          correctionId: 'r-3',
          setCategoryId: undefined,
          clearReimbursement: true,
        },
      ])
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.file.corrections[0].setReimbursement).toEqual({
        type: 'work',
        status: 'pending',
      });
      expect(result.file.corrections[2].clearReimbursement).toBe(true);
    }
  });

  it('exposes a valid approval block and no approval error', () => {
    const approval = {
      approvedBy: 'Fernando',
      approvedVia: 'chat',
      approvedAt: '2027-01-01T12:00:00.000Z',
    };
    const result = parseCorrectionsFile({ ...fileWith([validCorrection]), approval });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.approval).toEqual(approval);
      expect(result.approvalError).toBeNull();
    }
  });

  it('reports no approval and no error when the block is absent', () => {
    const result = parseCorrectionsFile(fileWith([validCorrection]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.approval).toBeNull();
      expect(result.approvalError).toBeNull();
    }
  });

  it('trims approvedBy and approvedVia and rejects whitespace-only values', () => {
    const padded = {
      approvedBy: '  Fernando  ',
      approvedVia: '  chat \t',
      approvedAt: '2027-01-01T12:00:00.000Z',
    };
    const okResult = parseCorrectionsFile({ ...fileWith([validCorrection]), approval: padded });
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.approval).toEqual({
        approvedBy: 'Fernando',
        approvedVia: 'chat',
        approvedAt: '2027-01-01T12:00:00.000Z',
      });
      expect(okResult.approvalError).toBeNull();
    }

    const blankCases = [
      { approvedBy: '   ', approvedVia: 'chat', approvedAt: '2027-01-01T12:00:00.000Z' },
      { approvedBy: 'Fernando', approvedVia: '\t \n', approvedAt: '2027-01-01T12:00:00.000Z' },
    ];
    for (const approval of blankCases) {
      const res = parseCorrectionsFile({ ...fileWith([validCorrection]), approval });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.approval).toBeNull();
        expect(res.approvalError).toBeTruthy();
      }
    }
  });

  it('never accepts a malformed approval block, but still parses the file', () => {
    const malformed: unknown[] = [
      { approvedBy: '', approvedVia: 'chat', approvedAt: '2027-01-01T12:00:00.000Z' },
      { approvedBy: 'Fernando', approvedVia: 'chat', approvedAt: 'yesterday' },
      { approvedBy: 'Fernando', approvedAt: '2027-01-01T12:00:00.000Z' },
      'Fernando approved this',
      null,
      42,
    ];
    for (const approval of malformed) {
      const result = parseCorrectionsFile({ ...fileWith([validCorrection]), approval });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.approval).toBeNull();
        expect(result.approvalError).toBeTruthy();
        expect(result.file.corrections).toHaveLength(1);
      }
    }
  });

  it('rejects malformed reimbursement markings', () => {
    const base = { ...validCorrection, setCategoryId: undefined };
    // 'shared' is not a type in the app's data model.
    expect(
      parseCorrectionsFile(
        fileWith([{ ...base, setReimbursement: { type: 'shared', status: 'pending' } }])
      ).ok
    ).toBe(false);
    expect(
      parseCorrectionsFile(
        fileWith([{ ...base, setReimbursement: { type: 'work', status: 'done' } }])
      ).ok
    ).toBe(false);
    expect(
      parseCorrectionsFile(
        fileWith([{ ...base, setReimbursement: { type: 'work', status: 'pending', amount: -5 } }])
      ).ok
    ).toBe(false);
    expect(
      parseCorrectionsFile(fileWith([{ ...base, clearReimbursement: false }])).ok
    ).toBe(false);
  });
});
