import { expect } from 'bun:test';

type ErrorMatcher = RegExp | ((err: unknown) => unknown);

function matchError(caught: unknown, matcher: ErrorMatcher | undefined): void {
  if (matcher instanceof RegExp) {
    const message = caught instanceof Error ? caught.message : String(caught);
    expect(message).toMatch(matcher);
    return;
  }
  if (typeof matcher === 'function') {
    const result = matcher(caught);
    // Predicates in the old node:assert style returned boolean; predicates that
    // already assert internally return undefined.
    if (typeof result === 'boolean') expect(result).toBe(true);
  }
}

/**
 * Assert that a promise or async thunk rejects. Captures the error exactly once
 * so the input is never invoked twice. Optional matcher is a RegExp against the
 * message or a boolean/asserting predicate.
 */
export async function expectRejects(
  value: Promise<unknown> | (() => Promise<unknown>),
  matcher?: ErrorMatcher,
): Promise<unknown> {
  let caught: unknown;
  try {
    await (typeof value === 'function' ? value() : value);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeTruthy();
  matchError(caught, matcher);
  return caught;
}

/**
 * Assert that a sync thunk throws. Captures the error exactly once.
 */
export function expectThrows(
  value: () => unknown,
  matcher?: ErrorMatcher,
): unknown {
  let caught: unknown;
  try {
    value();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeTruthy();
  matchError(caught, matcher);
  return caught;
}
