import type { UserData } from '../store/user-data';

export async function ingestSignal(
  hub: UserData,
  input: { signalType: string; payload: Record<string, unknown>; occurredAt: Date },
): Promise<void> {
  await hub.ingestSignal(input);
}
