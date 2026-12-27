import { z } from 'zod';
import type { SessionActivityProbe } from '../opencode/session-activity.js';
import type { WatchReports } from '../watch/contracts.js';
import type { WaitNote } from './report.js';
import type { DispatchEntry } from './runtime.js';
import { firstEstimate, minutesSince } from './status-delivery.js';
import { hasSettled } from './store.js';
import { hasUnendedTurn, turnsAfter } from './turns.js';

export interface AgentStanding {
  sessionId: string;
  machine?: string | undefined;
  state: 'working' | 'waiting' | 'stopped';
  wait?: Pick<WaitNote, 'since' | 'first' | 'waitingFor' | 'escalated'> | undefined;
}

export type ReadTeam = (parentSessionId: string) => Promise<AgentStanding[] | null>;

export interface LeadReportSources {
  watchReports?: WatchReports;
  readRemoteTeam?: ReadTeam;
}

interface TeamStandingOptions {
  watchReports: WatchReports | undefined;
  readRemoteTeam: ReadTeam;
  entries: ReadonlyMap<string, DispatchEntry>;
  load: () => Promise<void>;
  readRunning: SessionActivityProbe['fetchActiveSessionStatuses'];
  readInbox: (sessionId: string) => Promise<unknown[] | null>;
  persist: (ids: string[]) => Promise<void>;
  isUnsettled: (sessionId: string) => boolean;
  isStopped: () => boolean;
}

const SHOWN = 8;
const promptSchema = z.object({ type: z.literal('user') });

const holdsPrompt = (inbox: unknown[]) => inbox.some((item) => promptSchema.safeParse(item).success);

const mayOweNothing = (entry: DispatchEntry) => Boolean(entry.follow && entry.awaitingTurn)
  && !entry.remoteOwner && !entry.asked;

const isWorking = ({ state }: AgentStanding) => state === 'working';

const standingOf = (entry: DispatchEntry, running: boolean, unsettled: boolean): AgentStanding => {
  const { sessionId, episode, promptedAt = 0 } = entry;
  const said = running ? episode?.openTurn !== undefined && episode.openTurn > promptedAt : episode?.openTurn === undefined && hasSettled(entry);
  if (unsettled || !said) return { sessionId, state: 'working' };
  const wait = running ? episode : entry.waiting;
  if (!wait) return { sessionId, state: 'stopped' };
  return { sessionId, state: 'waiting', wait: { since: wait.since, first: firstEstimate(wait), waitingFor: wait.waitingFor, escalated: wait.escalated } };
};

export const createTeamStanding = ({ watchReports, readRemoteTeam, entries, load, readRunning, readInbox, persist, isUnsettled, isStopped }: TeamStandingOptions) => {
  const readStandings = async (parentSessionId: string) => {
    await load();
    const [statuses, remote] = await Promise.all([readRunning(), readRemoteTeam(parentSessionId)]);
    if (!statuses || !remote) return null;
    const local = Array.from(entries.values())
      .filter((entry) => !entry.remoteOwner && entry.parentSessionId === parentSessionId)
      .map((entry) => standingOf(entry, Boolean(statuses[entry.sessionId]), isUnsettled(entry.sessionId)));
    return { local, remote };
  };

  const withInboxes = async ({ local, remote }: NonNullable<Awaited<ReturnType<typeof readStandings>>>) => {
    const inboxes = await Promise.all(local.map(async (agent) => (isWorking(agent) ? [] : readInbox(agent.sessionId))));
    if (inboxes.includes(null)) return null;
    const prompted = local.map((agent, index): AgentStanding => (holdsPrompt(inboxes[index] ?? [])
      ? { sessionId: agent.sessionId, state: 'working' }
      : agent));
    return [...prompted, ...remote];
  };

  const readTeam: ReadTeam = async (parentSessionId) => {
    const standings = await readStandings(parentSessionId);
    return standings && withInboxes(standings);
  };

  const flushWhenNobodyWorks = async (parentSessionId: string) => {
    try {
      if (isStopped() || !watchReports?.pendingChildren(parentSessionId).length) return;
      const standings = await readStandings(parentSessionId);
      if (!standings || [...standings.local, ...standings.remote].some(isWorking)) return;
      const team = await withInboxes(standings);
      if (isStopped() || !team || team.some(isWorking)) return;
      watchReports.flush(parentSessionId, { everyoneStopped: team.every(({ state, wait }) => state === 'stopped' || wait?.escalated) });
    } catch (error) {
      console.warn(`[dispatch-results] could not check whether a session of ${parentSessionId} still works:`, error instanceof Error ? error.message : error);
    }
  };

  const readAfterInbox = async <Session extends { kind: string; records?: unknown[] }>(sessionId: string, readSession: () => Promise<Session | null>) => {
    const unprompted = Array.from(entries.values())
      .filter((entry) => entry.sessionId === sessionId && mayOweNothing(entry))
      .map((entry) => ({ entry, promptedAt: entry.promptedAt }));
    const inbox = unprompted.length > 0 ? await readInbox(sessionId) : [];
    const watched = await readSession();
    const settleUnprompted = async (): Promise<{ retry: boolean }> => {
      const open = unprompted
        .filter(({ entry, promptedAt }) => !isStopped() && entries.get(entry.id) === entry && entry.promptedAt === promptedAt && mayOweNothing(entry))
        .map(({ entry }) => entry);
      if (inbox === null) return { retry: open.length > 0 };
      const records = watched?.records;
      if (!records || holdsPrompt(inbox) || hasUnendedTurn(records)) return { retry: false };
      const settled = open.filter((entry) => turnsAfter(records, entry).length === 0);
      for (const entry of settled) delete entry.awaitingTurn;
      await persist(settled.map(({ id }) => id));
      return { retry: false };
    };
    return { watched, settleUnprompted };
  };

  return { readTeam, flushWhenNobodyWorks, readAfterInbox };
};

const listed = (label: string, names: string[]) => {
  if (names.length === 0) return [];
  const more = names.length > SHOWN ? ` and ${names.length - SHOWN} more` : '';
  return [`${label}: ${names.slice(0, SHOWN).join(', ')}${more}.`];
};

export const describeTeam = (team: readonly AgentStanding[], now: number) => {
  if (team.every(({ state }) => state === 'stopped')) return 'Every agent this session runs has stopped.';
  const name = ({ sessionId, machine }: AgentStanding) => `${sessionId}${machine ? ` on ${machine}` : ''}`;
  const named = (state: AgentStanding['state']) => team.filter((agent) => agent.state === state).map((agent) => {
    const { wait } = agent;
    if (!wait) return name(agent);
    const waitingFor = wait.waitingFor.length > 80 ? `${wait.waitingFor.slice(0, 79)}…` : wait.waitingFor;
    return `${name(agent)} for ${waitingFor.replace(/\s+/g, ' ')} (${minutesSince(wait.since, now)} min so far, first estimate ${wait.first} min)`;
  });
  const working = listed('Still working', named('working'));
  return [...(working.length > 0 ? working : ['No agent this session runs is working.']), ...listed('Stopped', named('stopped')), ...listed('Waiting', named('waiting'))].join(' ');
};
