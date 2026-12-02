// 每用户一个 Durable Object（idFromName(sub)）。本类只做 RPC 分发：
// schema、事务与领域规则在 store/user-store.ts、do/tx.ts、do/schema.ts。
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../config';
import { isDeleted, subHash } from '../lib/causally';
import { getDeletionReceipt } from '../meta/d1';
import {
  UserStore,
  type CancelFromSourceInput,
  type CaptureInput,
  type CreateNudgeInput,
  type DecideInput,
  type DeleteItemInput,
  type DeliveryInput,
  type FeedbackInput,
  type GuardrailValues,
  type Item,
  type MemoryFilter,
  type MemoryRecord,
  type OpenWindowInput,
  type StepInput,
  type UpdateItemInput,
  type WindowClaim,
} from '../store/user-store';
import { DomainError, durableStorage } from './tx';

export class UserHub extends DurableObject<Env> {
  private readonly store: UserStore;
  private readonly subName: string | null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new UserStore(durableStorage(ctx.storage));
    this.subName = ctx.id.name ?? null;
  }

  capture(input: CaptureInput) {
    return this.store.capture(input);
  }

  updateItem(input: UpdateItemInput) {
    return this.store.updateItem(input);
  }

  deleteItem(input: DeleteItemInput) {
    return this.store.deleteItem(input);
  }

  openWindow(input: OpenWindowInput) {
    return this.store.openWindow(input);
  }

  createNudge(input: CreateNudgeInput) {
    return this.store.createNudge(input);
  }

  getNudgeOrigin(itemId: string) { return this.store.getNudgeOrigin(itemId); }
  claimWindow(input: WindowClaim) { return this.store.claimWindow(input); }

  decide(input: DecideInput) {
    return this.store.decide(input);
  }

  recordFeedback(input: FeedbackInput) {
    return this.store.recordFeedback(input);
  }

  recordDelivery(input: DeliveryInput) {
    return this.store.recordDelivery(input);
  }

  cancelFromSource(input: CancelFromSourceInput) {
    return this.store.cancelFromSource(input);
  }

  getItem(itemId: string) {
    return this.store.getItem(itemId);
  }

  restoreItem(item: Item) {
    return this.store.restoreItem(item);
  }

  listItems(status?: string) {
    return this.store.listItems(status);
  }

  latestWindow(itemId: string) {
    return this.store.latestWindow(itemId);
  }

  findNudgeByWindow(windowId: string) {
    return this.store.findNudgeByWindow(windowId);
  }

  countNudgesForItem(itemId: string) {
    return this.store.countNudgesForItem(itemId);
  }

  recentLaterDecisions(itemIds: string[], sinceIso: string) {
    return this.store.recentLaterDecisions(itemIds, sinceIso);
  }

  recentDecisions(sinceIso: string, limit?: number) {
    return this.store.recentDecisions(sinceIso, limit);
  }

  countFeedback(sinceIso: string, feedbackType?: string) {
    return this.store.countFeedback(sinceIso, feedbackType);
  }

  listSteps(itemId: string) {
    return this.store.listSteps(itemId);
  }

  replaceSteps(itemId: string, steps: StepInput[]) {
    return this.store.replaceSteps(itemId, steps);
  }

  readGuardrails() {
    return this.store.readGuardrails();
  }

  writeGuardrails(patch: Partial<GuardrailValues>) {
    return this.store.writeGuardrails(patch);
  }

  readRhythm(category: string) {
    return this.store.readRhythm(category);
  }

  writeRhythm(
    category: string,
    policy: { due_offsets: { days_before: number; max_nudges: number }[]; cooldown_hours: number },
  ) {
    return this.store.writeRhythm(category, policy);
  }

  ingestSignal(input: { signalType: string; payload: Record<string, unknown>; occurredAt: Date | string }) {
    return this.store.ingestSignal(input);
  }

  latestContext() {
    return this.store.latestContext();
  }

  listMemories(filter?: MemoryFilter) {
    return this.store.listMemories(filter);
  }

  upsertMemory(input: Parameters<UserStore['upsertMemory']>[0]) {
    return this.store.upsertMemory(input);
  }

  restoreMemory(record: MemoryRecord) {
    return this.store.restoreMemory(record);
  }

  deleteMemory(target: { id?: string; key?: string }) {
    return this.store.deleteMemory(target);
  }

  recordAction(input: Parameters<UserStore['recordAction']>[0]) {
    return this.store.recordAction(input);
  }

  getAction(actionId: string) {
    return this.store.getAction(actionId);
  }

  markAction(actionId: string, status: string) {
    return this.store.markAction(actionId, status);
  }

  recordAgentCall(input: Parameters<UserStore['recordAgentCall']>[0]) {
    return this.store.recordAgentCall(input);
  }

  listAgentCalls(sinceIso: string, limit?: number) {
    return this.store.listAgentCalls(sinceIso, limit);
  }

  readProfile() {
    return this.store.readProfile();
  }

  writeProfile(patch: { nickname?: string; timezone?: string }) {
    return this.store.writeProfile(patch);
  }

  exportDump() {
    return this.store.exportDump();
  }

  async importDump(dump: Parameters<UserStore['importDump']>[0]) {
    // D1 删除账本是跨 DO 的权威事实；fresh DO 没有本地墓碑也不能绕过。
    if (!this.subName || !this.env.DB) throw new DomainError('restore requires d1 account ledger', 503);
    const hash = await subHash(this.subName);
    const [tombstoned, receipt] = await Promise.all([
      isDeleted(this.env.DB, this.subName),
      getDeletionReceipt(this.env.DB, hash),
    ]);
    if (tombstoned || receipt) throw new DomainError('account deleted; restore refused', 410);
    return this.store.importDump(dump);
  }

  behaviorSnapshot() {
    return this.store.behaviorSnapshot();
  }

  listBehaviorEvents(input: { after: number; limit?: number }) {
    return this.store.listBehaviorEvents(input);
  }

  handoff(input: Parameters<UserStore['handoff']>[0]) {
    return this.store.handoff(input);
  }

  handoffReceipt(sourceProduct: string, sourceItemId: string) {
    return this.store.handoffReceipt(sourceProduct, sourceItemId);
  }

  privacyDeleteHandoff(input: Parameters<UserStore['privacyDeleteHandoff']>[0]) {
    return this.store.privacyDeleteHandoff(input);
  }

  deleteAllData() {
    return this.store.deleteAllData();
  }
}
