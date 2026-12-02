// 每用户一个 Durable Object（idFromName(sub)）。本类只做 RPC 分发：
// schema、事务与领域规则在 store/user-store.ts、do/tx.ts、do/schema.ts。
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../config';
import {
  UserStore,
  type CancelFromSourceInput,
  type CaptureInput,
  type CreateNudgeInput,
  type DecideInput,
  type DeleteItemInput,
  type DeliveryInput,
  type FeedbackInput,
  type OpenWindowInput,
  type UpdateItemInput,
} from '../store/user-store';
import { durableStorage } from './tx';

export class UserHub extends DurableObject<Env> {
  private readonly store: UserStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new UserStore(durableStorage(ctx.storage));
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
}
