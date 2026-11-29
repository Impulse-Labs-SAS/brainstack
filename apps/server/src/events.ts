// Events: what the services report, with who did it and through what.
//
// The services say what changed and in whose vault (`services/events.ts`).
// Who did it is the request's business: a request runs inside `requestScope`,
// and an event emitted anywhere beneath it — a tRPC procedure, an MCP tool,
// the batch they share — is stamped with that request's caller. Nothing has to
// pass the caller down through every service call to get there.
//
// The bus is only built when some plugin listens; without one, no service is
// handed an `emit`. Every request still runs in a scope, because `@username`
// mentions need to know who wrote them (`currentActorId`).

import { AsyncLocalStorage } from 'node:async_hooks';

import type { Context, MiddlewareHandler } from 'hono';
import type { Logger } from 'pino';

import type { AuthBindings, Principal } from './http/middleware/auth.js';
import type { EmitEvent, EventInput } from './services/events.js';
import type { MentionReport } from './services/MentionService.js';

/** Through what an event was caused. */
export type EventVia = 'web' | 'api' | 'mcp' | 'plugin' | 'system';

/** One event, as a plugin's `onEvent` hears it. */
export type BrainStackEvent = EventInput & {
  /**
   * Who did it: the signed-in caller, the account a sign-up created, or null
   * for what nobody asked for (boot, a command, an unauthenticated request).
   * Not the owner: a note added to a shared folder is the owner's, written by
   * someone else.
   */
  actorId: string | null;
  via: EventVia;
  at: number;
};

export type EventListener = (event: BrainStackEvent) => void | Promise<void>;

interface RequestFacts {
  c: Context<AuthBindings>;
  /** What became of the mentions this request's writes added. */
  mentionReports: MentionReport[];
}

const scope = new AsyncLocalStorage<RequestFacts>();

/** Runs the rest of the request where events can see who is calling. */
export const requestScope: MiddlewareHandler<AuthBindings> = (c, next) =>
  scope.run({ c, mentionReports: [] }, () => next());

/** What a request says about its caller, read when the event happens. */
function callerOf(facts: RequestFacts | undefined): { actorId: string | null; via: EventVia } {
  if (!facts) return { actorId: null, via: 'system' };
  const principal = facts.c.get('principal') as Principal | undefined;
  const path = facts.c.req.path;
  const via: EventVia = /\/mcp(\/|$)/.test(path)
    ? 'mcp'
    : /\/plugins\//.test(path)
      ? 'plugin'
      : principal?.kind === 'apiKey'
        ? 'api'
        : 'web';
  return { actorId: principal?.user.id ?? null, via };
}

/**
 * Who the current request is from, or null outside of one (boot, a command,
 * a test calling a service directly) or before anyone signed in.
 */
export function currentActorId(): string | null {
  return callerOf(scope.getStore()).actorId;
}

/** Keeps a write's mention report for the request's answer. Outside a request, drops it. */
export function reportMentions(report: MentionReport): void {
  scope.getStore()?.mentionReports.push(report);
}

/** The mention reports this request gathered so far, emptying the list. */
export function takeMentionReports(): MentionReport[] {
  const facts = scope.getStore();
  if (!facts) return [];
  return facts.mentionReports.splice(0);
}

/**
 * The `emit` services are handed: stamps each event and hands it to every
 * listener in turn, after the write that caused it. A listener that throws is
 * logged; the write and its answer stand.
 */
export function buildEventBus(
  listeners: readonly { name: string; listen: EventListener }[],
  logger: Logger,
): EmitEvent {
  return async (input) => {
    const caller = callerOf(scope.getStore());
    const event = {
      ...input,
      actorId: input.actorId !== undefined ? input.actorId : caller.actorId,
      via: caller.via,
      at: Date.now(),
    } as BrainStackEvent;
    for (const { name, listen } of listeners) {
      try {
        await listen(event);
      } catch (err) {
        logger.error({ err, plugin: name, event: event.type }, 'onEvent failed');
      }
    }
  };
}
