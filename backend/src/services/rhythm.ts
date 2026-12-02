import type { UserData } from '../store/user-data';
import type { RhythmRecord } from '../store/user-store';

export interface RhythmPolicy {
  category: string;
  dueOffsets: { days_before: number; max_nudges: number }[];
  cooldownHours: number;
  agentManaged: boolean;
}

/** Q15 定案的类目默认节奏（agent 可覆盖，覆盖写入 per-user DO 的 rhythm 表） */
export const DEFAULT_RHYTHMS: Record<string, RhythmPolicy> = {
  bill: { category: 'bill', dueOffsets: [{ days_before: 10, max_nudges: 1 }, { days_before: 3, max_nudges: 1 }], cooldownHours: 72, agentManaged: true },
  return: { category: 'return', dueOffsets: [{ days_before: 3, max_nudges: 1 }, { days_before: 5, max_nudges: 1 }, { days_before: 1, max_nudges: 1 }], cooldownHours: 72, agentManaged: true },
  study: { category: 'study', dueOffsets: [{ days_before: 10, max_nudges: 1 }, { days_before: 5, max_nudges: 1 }, { days_before: 3, max_nudges: 1 }], cooldownHours: 72, agentManaged: true },
  social: { category: 'social', dueOffsets: [], cooldownHours: 72, agentManaged: true },
  chore: { category: 'chore', dueOffsets: [], cooldownHours: 72, agentManaged: true },
  life: { category: 'life', dueOffsets: [], cooldownHours: 72, agentManaged: true },
};

function normalize(row: RhythmRecord): RhythmPolicy {
  const base = DEFAULT_RHYTHMS[row.category] ?? DEFAULT_RHYTHMS.life;
  const offsets = Array.isArray(row.due_offsets)
    ? row.due_offsets
        .map((o) => ({ days_before: Number(o.days_before ?? 0), max_nudges: Number(o.max_nudges ?? 1) }))
        .filter((o) => Number.isFinite(o.days_before))
    : base.dueOffsets;
  return {
    category: row.category,
    dueOffsets: offsets.length ? offsets : base.dueOffsets,
    cooldownHours: Number.isFinite(Number(row.cooldown_hours)) ? Number(row.cooldown_hours) : base.cooldownHours,
    agentManaged: row.agent_managed,
  };
}

export function rhythmForRow(category: string, row: RhythmRecord | null): RhythmPolicy {
  return row ? normalize(row) : (DEFAULT_RHYTHMS[category] ?? DEFAULT_RHYTHMS.life);
}

export async function getRhythm(hub: UserData, category: string): Promise<RhythmPolicy> {
  return rhythmForRow(category, await hub.readRhythm(category));
}

export async function setRhythm(
  hub: UserData,
  category: string,
  input: { dueOffsets?: { days_before: number; max_nudges: number }[]; cooldownHours?: number },
): Promise<RhythmPolicy> {
  const current = await getRhythm(hub, category);
  const dueOffsets = input.dueOffsets ?? current.dueOffsets;
  const cooldownHours = input.cooldownHours ?? current.cooldownHours;
  const saved = await hub.writeRhythm(category, { due_offsets: dueOffsets, cooldown_hours: cooldownHours });
  return { category, dueOffsets: saved.due_offsets, cooldownHours: saved.cooldown_hours, agentManaged: saved.agent_managed };
}
