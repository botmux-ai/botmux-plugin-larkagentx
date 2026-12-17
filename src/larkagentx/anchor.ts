import type { MessageAnchor, LarkAgentXMessageItem } from '../types.ts';

const MAX_TIME_WINDOW_MS = 120_000; // 2 minutes tolerance for clock skew / delivery lag
const TIGHT_TIME_WINDOW_MS = 5_000;
const MEDIUM_TIME_WINDOW_MS = 30_000;
const AMBIGUITY_MARGIN = 15;
const STOP_SCAN_OLDER_THAN_MS = 10 * 60_000;

export function normalizeAnchorTimeMs(anchor: MessageAnchor | undefined): number | undefined {
  if (!anchor) return undefined;
  const raw = anchor.createTimeMs ?? anchor.timestampMs ?? anchor.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function normalizeMatchText(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTrailingEllipsis(text: string): string {
  return text.replace(/(?:\.\.\.|…)+$/, '').trim();
}

function stripLeadingMentions(text: string): string {
  return text.replace(/^(?:@[^\s@]+\s+)+/, '').trim();
}

function normalizeSender(raw: string | undefined): string {
  if (!raw) return '';
  return raw.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

interface TextMatchResult {
  matched: boolean;
  score: number;
  strong: boolean;
}

function matchTextSnippet(anchorRaw: string, messageRaw: string): TextMatchResult {
  const anchorNorm = stripTrailingEllipsis(normalizeMatchText(anchorRaw));
  const msgNorm = normalizeMatchText(messageRaw);
  if (!anchorNorm || !msgNorm) {
    return { matched: false, score: 0, strong: false };
  }

  if (anchorNorm === msgNorm) {
    return { matched: true, score: 70, strong: true };
  }

  const anchorNoMention = stripLeadingMentions(anchorNorm);
  const msgNoMention = stripLeadingMentions(msgNorm);
  if (anchorNoMention && msgNoMention && anchorNoMention === msgNoMention) {
    return { matched: true, score: 66, strong: true };
  }

  if (anchorNorm.length >= 6 && msgNorm.startsWith(anchorNorm)) {
    return { matched: true, score: 62, strong: anchorNorm.length >= 10 };
  }

  if (anchorNorm.length >= 6 && msgNorm.includes(anchorNorm)) {
    return { matched: true, score: 56, strong: anchorNorm.length >= 12 };
  }

  if (msgNorm.length >= 6 && anchorNorm.includes(msgNorm)) {
    return { matched: true, score: 50, strong: msgNorm.length >= 12 };
  }

  if (anchorNoMention.length >= 6 && msgNoMention.includes(anchorNoMention)) {
    return { matched: true, score: 52, strong: anchorNoMention.length >= 12 };
  }

  // Handle long messages truncated at different lengths
  const prefixLen = Math.min(anchorNorm.length, msgNorm.length);
  if (prefixLen >= 24 && anchorNorm.slice(0, prefixLen) === msgNorm.slice(0, prefixLen)) {
    return { matched: true, score: 58, strong: true };
  }

  // Case-insensitive fallback for ASCII / mixed snippets
  const anchorLower = anchorNorm.toLowerCase();
  const msgLower = msgNorm.toLowerCase();
  if (anchorLower === msgLower) {
    return { matched: true, score: 64, strong: true };
  }
  if (anchorLower.length >= 8 && msgLower.includes(anchorLower)) {
    return { matched: true, score: 48, strong: anchorLower.length >= 12 };
  }

  return { matched: false, score: 0, strong: false };
}

export interface AnchorMatchCandidate {
  message: LarkAgentXMessageItem;
  score: number;
  timeDeltaMs?: number;
}

/**
 * Matches a target `openMessageId` + `MessageAnchor` against a page of LarkAgentX messages.
 *
 * Fail-closed invariants:
 * - Exact `openMessageId` equality wins immediately.
 * - Requires at least one decisive combination of signals (never guesses on sender alone).
 * - Rejects candidates outside the timestamp tolerance window when both timestamps exist.
 * - Rejects ambiguous ties rather than risking posting into the wrong thread.
 */
export function findBestAnchorMatch(
  messages: readonly LarkAgentXMessageItem[],
  opts: {
    openMessageId?: string;
    anchor?: MessageAnchor;
  },
): LarkAgentXMessageItem | null {
  const targetOpenId = opts.openMessageId?.trim() || opts.anchor?.openMessageId?.trim();
  if (targetOpenId) {
    const exact = messages.find(m => m.openMessageId && m.openMessageId === targetOpenId);
    if (exact) return exact;
  }

  const anchor = opts.anchor;
  if (!anchor) return null;

  const anchorTimeMs = normalizeAnchorTimeMs(anchor);
  const anchorText = normalizeMatchText(anchor.textSnippet ?? anchor.text);
  const anchorSenderName = normalizeSender(anchor.senderName);
  const anchorSenderId = anchor.senderId?.trim() || '';
  const anchorSenderOpenId = anchor.senderOpenId?.trim() || '';

  const hasTime = anchorTimeMs !== undefined;
  const hasText = anchorText.length > 0;
  const hasSender = Boolean(anchorSenderName || anchorSenderId || anchorSenderOpenId);

  // Need at least timestamp or text snippet — never match solely by senderName
  if (!hasTime && !hasText) return null;

  const scored: AnchorMatchCandidate[] = [];

  for (const msg of messages) {
    let score = 0;
    let timeMatched = false;
    let tightTime = false;
    let timeDeltaMs: number | undefined;

    if (hasTime && msg.createTimeMs !== undefined) {
      timeDeltaMs = Math.abs(msg.createTimeMs - anchorTimeMs);
      if (timeDeltaMs > MAX_TIME_WINDOW_MS) {
        continue; // Hard timestamp exclusion
      }
      timeMatched = true;
      if (timeDeltaMs <= 2_000) {
        score += 45;
        tightTime = true;
      } else if (timeDeltaMs <= TIGHT_TIME_WINDOW_MS) {
        score += 38;
        tightTime = true;
      } else if (timeDeltaMs <= MEDIUM_TIME_WINDOW_MS) {
        score += 24;
      } else {
        score += 12;
      }
    }

    let textRes: TextMatchResult = { matched: false, score: 0, strong: false };
    if (hasText) {
      const msgText = normalizeMatchText(msg.text);
      if (!msgText) {
        continue; // Anchor expects text, candidate has none
      }
      textRes = matchTextSnippet(anchorText, msgText);
      if (!textRes.matched) {
        continue; // Text mismatch disqualifies candidate
      }
      score += textRes.score;
    }

    let senderMatched = false;
    let senderMismatch = false;
    if (hasSender) {
      if (anchorSenderOpenId && msg.senderOpenId && anchorSenderOpenId === msg.senderOpenId) {
        senderMatched = true;
        score += 30;
      } else if (anchorSenderId && msg.senderId && anchorSenderId === msg.senderId) {
        senderMatched = true;
        score += 30;
      } else if (anchorSenderName && msg.senderName) {
        const msgSender = normalizeSender(msg.senderName);
        if (msgSender === anchorSenderName) {
          senderMatched = true;
          score += 25;
        } else if (
          anchorSenderName.length >= 2 &&
          msgSender.length >= 2 &&
          (msgSender.includes(anchorSenderName) || anchorSenderName.includes(msgSender))
        ) {
          senderMatched = true;
          score += 14;
        } else {
          senderMismatch = true;
        }
      }
    }

    // If sender explicitly mismatches, only allow if BOTH tight timestamp and strong text match
    if (senderMismatch) {
      if (!(tightTime && textRes.strong)) {
        continue;
      }
      score -= 10;
    }

    // Verify minimum decisive evidence
    const decisive =
      (textRes.matched && timeMatched) ||
      (textRes.strong && senderMatched) ||
      (textRes.strong && !hasTime && !hasSender && anchorText.length >= 16) ||
      (!hasText && tightTime && senderMatched);

    if (!decisive) continue;

    scored.push({ message: msg, score, timeDeltaMs });
  }

  if (scored.length === 0) return null;

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const da = a.timeDeltaMs ?? Number.MAX_SAFE_INTEGER;
    const db = b.timeDeltaMs ?? Number.MAX_SAFE_INTEGER;
    return da - db;
  });

  const best = scored[0]!;
  if (scored.length >= 2) {
    const second = scored[1]!;
    if (best.score - second.score < AMBIGUITY_MARGIN) {
      // Allow disambiguation only if best has strictly tighter timestamp (<2s vs >15s)
      const bestTight = best.timeDeltaMs !== undefined && best.timeDeltaMs <= 2_000;
      const secondFar = second.timeDeltaMs === undefined || second.timeDeltaMs >= 15_000;
      if (!(bestTight && secondFar)) {
        return null; // Fail closed on ambiguous match
      }
    }
  }

  return best.message;
}

/**
 * Returns true if the page's oldest message is already significantly older than the
 * anchor timestamp, meaning further backward pagination cannot contain the target.
 */
export function isPageOlderThanAnchor(
  messages: readonly LarkAgentXMessageItem[],
  anchor: MessageAnchor | undefined,
): boolean {
  const anchorTimeMs = normalizeAnchorTimeMs(anchor);
  if (anchorTimeMs === undefined || messages.length === 0) return false;
  let oldest = Number.POSITIVE_INFINITY;
  for (const msg of messages) {
    if (msg.createTimeMs !== undefined && msg.createTimeMs < oldest) {
      oldest = msg.createTimeMs;
    }
  }
  if (!Number.isFinite(oldest)) return false;
  return oldest < anchorTimeMs - STOP_SCAN_OLDER_THAN_MS;
}
