import type { CalendarEvent } from './calendar';
import type { SampleTask } from './sampleTasks';

export interface BusyDayMoveCandidate {
  task: SampleTask;
  targetDate: string;
  targetDates: string[];
}

export interface BusyDayInsight {
  id: string;
  date: string;
  taskCount: number;
  eventCount: number;
  candidates: BusyDayMoveCandidate[];
}

export interface TaskInsight {
  id: string;
  taskId: string;
  kind: 'deadline' | 'stale';
  title: string;
  reason: string;
}

const BUSY_DAY_THRESHOLD = 7;
const ANALYSIS_DAYS = 7;
const TARGET_LOOKAHEAD_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function dateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dateAfter(dateStr: string, offset: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(year, month - 1, day + offset);
  return dateKey(date);
}

function getTaskMoveRank(task: SampleTask): number {
  const priorityRank = task.priority === 'low' ? 0 : task.priority === 'medium' ? 1 : task.priority === 'high' ? 2 : 0;
  return priorityRank * 100 + (task.checkpoints?.length ?? 0) * 10;
}

function dateOffsetFromToday(dateStr: string, now: Date): number {
  const [year, month, day] = dateStr.split('-').map(Number);
  if (![year, month, day].every(Number.isFinite)) return Number.POSITIVE_INFINITY;
  const target = new Date(year, month - 1, day).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((target - today) / DAY_MS);
}

function getDueAt(task: SampleTask): number {
  const [year, month, day] = task.dueDate.split('-').map(Number);
  if (![year, month, day].every(Number.isFinite)) return Number.NaN;
  const [hours, minutes] = (task.dueTime || '23:59').split(':').map(Number);
  return new Date(year, month - 1, day, hours || 0, minutes || 0).getTime();
}

function getLastActivity(task: SampleTask): number {
  const checkpointTimes = (task.checkpoints ?? [])
    .map((checkpoint) => Date.parse(checkpoint.timestamp))
    .filter(Number.isFinite);
  const createdAt = Date.parse(task.createdAt);
  return Math.max(Number.isFinite(createdAt) ? createdAt : 0, ...checkpointTimes);
}

/** Build short, explainable deadline and stale-task nudges from existing task fields. */
export function getTaskInsights(tasks: readonly SampleTask[], now: Date, limit = 2): TaskInsight[] {
  const activeTasks = tasks.filter((task) => task.state === 'active' && !task.isArchived);
  const deadlineInsights: TaskInsight[] = activeTasks
    .filter((task) => {
      const daysUntilDue = dateOffsetFromToday(task.dueDate, now);
      return daysUntilDue >= 0 && daysUntilDue <= 1 && !(task.checkpoints?.length);
    })
    .map((task) => {
      const hoursUntilDue = (getDueAt(task) - now.getTime()) / (60 * 60 * 1000);
      const urgent = hoursUntilDue >= 0 && hoursUntilDue <= 24;
      return {
        id: `deadline:${task.id}`,
        taskId: task.id,
        kind: 'deadline' as const,
        title: urgent ? 'Due within 24 hours · no progress update' : 'Due tomorrow · no progress update',
        reason: `“${task.title}” is coming up and has no checkpoint yet.`,
      };
    })
    .sort((a, b) => {
      const taskA = activeTasks.find((task) => task.id === a.taskId)!;
      const taskB = activeTasks.find((task) => task.id === b.taskId)!;
      return getDueAt(taskA) - getDueAt(taskB) || getTaskMoveRank(taskA) - getTaskMoveRank(taskB);
    });

  const deadlineTaskIds = new Set(deadlineInsights.map((insight) => insight.taskId));
  const staleInsights: TaskInsight[] = activeTasks
    .filter((task) => {
      if (deadlineTaskIds.has(task.id)) return false;
      const lastActivity = getLastActivity(task);
      return lastActivity > 0 && now.getTime() - lastActivity >= 3 * DAY_MS;
    })
    .map((task) => {
      const quietDays = Math.floor((now.getTime() - getLastActivity(task)) / DAY_MS);
      return {
        id: `stale:${task.id}`,
        taskId: task.id,
        kind: 'stale' as const,
        title: `No update in ${quietDays} days`,
        reason: `“${task.title}” has been quiet for a few days. Still working on it, or should the date change?`,
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));

  return [...deadlineInsights, ...staleInsights].slice(0, Math.max(0, limit));
}

/** Find a crowded day and up to two lower-priority tasks that could move to a lighter day. */
export function getBusyDayInsight(
  tasks: readonly SampleTask[],
  events: readonly CalendarEvent[],
  now: Date
): BusyDayInsight | null {
  const activeTasks = tasks.filter((task) => task.state === 'active' && !task.isArchived);
  const standaloneEvents = events.filter((event) => !event.linkedTaskId);
  const dayLoads = new Map<string, { tasks: SampleTask[]; eventCount: number }>();

  for (let offset = 0; offset < ANALYSIS_DAYS + TARGET_LOOKAHEAD_DAYS; offset += 1) {
    dayLoads.set(dateAfter(dateKey(now), offset), { tasks: [], eventCount: 0 });
  }
  for (const task of activeTasks) {
    dayLoads.get(task.dueDate)?.tasks.push(task);
  }
  for (const event of standaloneEvents) {
    const load = dayLoads.get(event.date);
    if (load) load.eventCount += 1;
  }

  const busiest = [...dayLoads.entries()].slice(0, ANALYSIS_DAYS)
    .map(([date, load]) => ({ date, ...load, total: load.tasks.length + load.eventCount }))
    .sort((a, b) => b.total - a.total || a.date.localeCompare(b.date))[0];
  if (!busiest || busiest.total < BUSY_DAY_THRESHOLD || busiest.tasks.length === 0) return null;

  const lighterDates = Array.from({ length: TARGET_LOOKAHEAD_DAYS }, (_, index) =>
    dateAfter(busiest.date, index + 1)
  )
    .map((date) => ({ date, load: dayLoads.get(date) }))
    .filter((entry): entry is { date: string; load: { tasks: SampleTask[]; eventCount: number } } => Boolean(entry.load))
    .map((entry) => ({ ...entry, total: entry.load.tasks.length + entry.load.eventCount }))
    .sort((a, b) => a.total - b.total || a.date.localeCompare(b.date));

  const targetDates = lighterDates
    .filter((entry) => entry.total + 1 < busiest.total)
    .map((entry) => entry.date);
  const target = lighterDates.find((entry) => entry.total + 1 < busiest.total);
  let candidates: BusyDayMoveCandidate[] = [];
  if (target) {
    const maxMoves = Math.min(2, Math.ceil((busiest.total - target.total) / 2));
    candidates = [...busiest.tasks]
      .sort((a, b) => getTaskMoveRank(a) - getTaskMoveRank(b) || a.title.localeCompare(b.title))
      .slice(0, maxMoves)
      .map((task) => ({ task, targetDate: target.date, targetDates }));
  }

  return {
    id: `busy-day:${busiest.date}`,
    date: busiest.date,
    taskCount: busiest.tasks.length,
    eventCount: busiest.eventCount,
    candidates,
  };
}
