import { StepError } from '../errors.ts';
import type { RunContext } from '../runtime/context.ts';
import { compileFilter, probeOf, probeOfRequest } from '../runtime/network.ts';
import { findMatches } from '../runtime/selectors.ts';
import { given, type Optional } from './shared.ts';

export interface ConditionArgs {
  operator?: Optional<string>;
  request?: Optional<{ method?: Optional<string>; url?: Optional<string> }>;
  response?: Optional<{
    statuses?: Optional<Array<number | null>>;
    codes?: Optional<Array<number | null>>;
    url?: Optional<string>;
  }>;
  selector?: Optional<string>;
  visible?: Optional<boolean>;
}

/**
 * Decides an `if` / `ifnot` condition from the state of the page right now and from the traffic it
 * has produced so far. Nothing is waited for: a condition is a question, not a step that can time out.
 */
export async function conditionHolds(ctx: RunContext, args: ConditionArgs): Promise<boolean> {
  const outcomes: boolean[] = [];

  if (given(args.selector)) {
    const visible = args.visible === true;
    const groups = await findMatches(ctx, args.selector, { visible, inViewport: visible, wait: false, timeoutMs: 0 });
    outcomes.push(groups.length > 0);
  }

  const page = ctx.page;
  const history = ctx.network.since(0).filter((entry) => entry.page === page);
  if (given(args.request)) {
    // The parts of one condition narrow it down together; `operator` combines whole conditions.
    const matches = compileFilter({
      url: [args.request.url ?? null],
      method: [args.request.method ?? null],
      operator: 'and',
    });
    outcomes.push(history.some((entry) => matches(probeOfRequest(entry.request))));
  }
  if (given(args.response)) {
    const matches = compileFilter({
      url: [args.response.url ?? null],
      status: [...(args.response.statuses ?? []), ...(args.response.codes ?? [])],
      operator: 'and',
    });
    outcomes.push(history.some((entry) => entry.response !== null && matches(probeOf(entry))));
  }

  if (outcomes.length === 0) throw new StepError('A condition needs at least one of selector, request or response.');
  return args.operator === 'and' ? outcomes.every(Boolean) : outcomes.some(Boolean);
}
