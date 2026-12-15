#!/usr/bin/env node
// CPU-only, explicit pre-MET check. This does NOT establish reviewer identity,
// sign a human approval, install a DSH hook, or execute tests/GPU work.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ContinuityError, safeFile, sha256 } from './continuity-state.mjs';

const SHA = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,100}$/;

function pinned(root, item, requiredPath, label) {
  if (!item || item.path !== requiredPath || !SHA.test(item.sha256)) {
    throw new ContinuityError('REVIEW_INVALID', `${label} path/hash mismatch`);
  }
  const actual = sha256(readFileSync(safeFile(root, item, label)));
  if (actual !== item.sha256) throw new ContinuityError('REVIEW_STALE', `${label} bytes changed`);
  return readFileSync(safeFile(root, item, label), 'utf8');
}

/** Explicit Lead preflight before Planner writes MET. Machine receipt is
 * Reviewer-owned and refers to a separate immutable Planner proposal. */
export function verifyCheckpointReview(taskRoot, receiptPath, { expectedCheckpoint, expectedProposalSha } = {}) {
  const root = resolve(taskRoot);
  const receiptFile = safeFile(root, { path: receiptPath }, 'review receipt');
  let receipt;
  try { receipt = JSON.parse(readFileSync(receiptFile, 'utf8')); }
  catch { throw new ContinuityError('REVIEW_INVALID', 'receipt is not JSON'); }
  const id = receipt?.checkpointId;
  if (receipt?.format !== 1 || !ID.test(id ?? '') || (expectedCheckpoint && id !== expectedCheckpoint)
    || receipt.verdict !== 'ACCEPT' || !ID.test(receipt.reviewerSessionId ?? '')
    || !SHA.test(receipt.indexSha256 ?? '')) {
    throw new ContinuityError('REVIEW_INVALID', 'receipt needs exact checkpoint, ACCEPT, reviewer identity and prior index SHA');
  }
  if (receipt.authorSessionIds?.includes(receipt.reviewerSessionId)) {
    throw new ContinuityError('REVIEW_INVALID', 'reviewer cannot be a listed evidence/analysis author');
  }
  if (!Array.isArray(receipt.authorSessionIds) || receipt.authorSessionIds.length === 0
    || receipt.authorSessionIds.some(author => !ID.test(author))) {
    throw new ContinuityError('REVIEW_INVALID', 'named proposer and evidence/analysis authors are required');
  }
  const base = `records/reviews/checkpoints/${id}`;
  if (!receiptPath.startsWith(`${base}/`) || !receiptPath.endsWith('.json')) {
    throw new ContinuityError('REVIEW_INVALID', 'receipt must live in its checkpoint review directory');
  }
  const proposalPath = receipt?.proposal?.path;
  if (typeof proposalPath !== 'string' || !new RegExp(`^${base}/proposals/[A-Za-z0-9_-]+\\.md$`).test(proposalPath)) {
    throw new ContinuityError('REVIEW_INVALID', 'proposal path is not in this checkpoint');
  }
  const proposal = pinned(root, receipt.proposal, proposalPath, 'immutable Planner proposal');
  if (expectedProposalSha && receipt.proposal.sha256 !== expectedProposalSha) {
    throw new ContinuityError('REVIEW_STALE', 'requested proposal SHA differs from reviewed SHA');
  }
  if (!new RegExp(`^Checkpoint: ${id}$`, 'm').test(proposal)
    || !/^Status: PROPOSED_MET$/m.test(proposal)
    || !new RegExp(`^Current index SHA256: ${receipt.indexSha256}$`, 'm').test(proposal)) {
    throw new ContinuityError('REVIEW_INVALID', 'proposal lacks exact checkpoint, proposed status or prior index hash');
  }
  const reportPath = receipt?.report?.path;
  if (typeof reportPath !== 'string' || !new RegExp(`^${base}/[A-Za-z0-9_-]+\\.md$`).test(reportPath)) {
    throw new ContinuityError('REVIEW_INVALID', 'review report path is not in this checkpoint');
  }
  const report = pinned(root, receipt.report, reportPath, 'Reviewer report');
  if (!new RegExp(`^Checkpoint: ${id}$`, 'm').test(report)
    || !/^Verdict: ACCEPT$/m.test(report)
    || !new RegExp(`^Proposal SHA256: ${receipt.proposal.sha256}$`, 'm').test(report)
    || !new RegExp(`^Reviewer: ${receipt.reviewerSessionId}$`, 'm').test(report)) {
    throw new ContinuityError('REVIEW_INVALID', 'report lacks exact ACCEPT, reviewer identity or proposal binding');
  }
  const currentIndexSha = sha256(readFileSync(safeFile(root, { path: 'records/checkpoints.md' }, 'checkpoint index')));
  if (currentIndexSha !== receipt.indexSha256) {
    throw new ContinuityError('REVIEW_STALE', 'Planner index changed after proposal/review; freeze and review new bytes');
  }
  return Object.freeze({ checkpointId: id, proposalSha256: receipt.proposal.sha256,
    reviewSha256: receipt.report.sha256, receiptSha256: sha256(readFileSync(receiptFile)),
    indexBeforeSha256: currentIndexSha, reviewerSessionId: receipt.reviewerSessionId });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [taskRoot, receiptPath] = process.argv.slice(2);
  if (!taskRoot || !receiptPath) {
    console.error('use: node checkpoint-review-gate.mjs ABS_TASK_ROOT records/reviews/checkpoints/<id>/<review-id>.json');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(verifyCheckpointReview(taskRoot, receiptPath))); }
    catch (error) { console.error(String(error)); process.exitCode = 1; }
  }
}
