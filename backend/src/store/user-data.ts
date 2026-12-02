// 路由与服务面向的每用户数据面：生产是 UserHub 的 DO stub，单测是进程内 UserStore。
// 所有方法都是异步的（Durable Object RPC 天然返回 Promise），实现里不出现旧 Node 数据服务。
import type {
  ActionRecord,
  CancelFromSourceInput,
  CancelFromSourceResult,
  CaptureInput,
  CaptureResult,
  CreateNudgeInput,
  CreateNudgeResult,
  DecideInput,
  DecideResult,
  DecisionRecord,
  DeleteItemInput,
  DeleteItemResult,
  DeliveryInput,
  DeliveryResult,
  FeedbackInput,
  FeedbackResult,
  GuardrailValues,
  Item,
  ItemWithReason,
  MemoryFilter,
  MemoryRecord,
  OpenWindowInput,
  OpenWindowResult,
  ProfileRecord,
  RhythmRecord,
  StepInput,
  StepRecord,
  UpdateItemInput,
  UpdateItemResult,
  Window,
  WindowClaim, NudgeOrigin,
} from './user-store';
import type { UserDump } from '../do/dump';
import type {
  BehaviorEventPage,
  BehaviorSnapshot,
  HandoffDeleteInput,
  HandoffInput,
  HandoffReceipt,
} from '../do/behavior';

export interface AgentCallInput {
  sessionId?: string;
  provider?: string | null;
  model?: string | null;
  ok: boolean;
  degraded: boolean;
  latencyMs: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  error?: string | null;
}

export interface ActionInput {
  sessionId?: string;
  tool: string;
  args: Record<string, unknown>;
  before: unknown;
  after: unknown;
}

export interface UserData {
  getNudgeOrigin(itemId: string): Promise<NudgeOrigin>;
  claimWindow(input: WindowClaim): Promise<{ item_id: string; title: string; body: string } | null>;
  capture(input: CaptureInput): Promise<CaptureResult>;
  updateItem(input: UpdateItemInput): Promise<UpdateItemResult>;
  deleteItem(input: DeleteItemInput): Promise<DeleteItemResult>;
  openWindow(input: OpenWindowInput): Promise<OpenWindowResult>;
  createNudge(input: CreateNudgeInput): Promise<CreateNudgeResult>;
  decide(input: DecideInput): Promise<DecideResult>;
  recordFeedback(input: FeedbackInput): Promise<FeedbackResult>;
  recordDelivery(input: DeliveryInput): Promise<DeliveryResult>;
  cancelFromSource(input: CancelFromSourceInput): Promise<CancelFromSourceResult>;

  getItem(itemId: string): Promise<Item | null>;
  restoreItem(item: Item): Promise<Item>;
  listItems(status?: string): Promise<ItemWithReason[]>;
  latestWindow(itemId: string): Promise<Window | null>;
  findNudgeByWindow(windowId: string): Promise<{ id: string } | null>;
  countNudgesForItem(itemId: string): Promise<number>;
  recentLaterDecisions(itemIds: string[], sinceIso: string): Promise<{ item_id: string; decided_at: string }[]>;
  recentDecisions(sinceIso: string, limit?: number): Promise<DecisionRecord[]>;
  countFeedback(sinceIso: string, feedbackType?: string): Promise<number>;

  listSteps(itemId: string): Promise<StepRecord[]>;
  replaceSteps(itemId: string, steps: StepInput[]): Promise<StepRecord[]>;

  readGuardrails(): Promise<GuardrailValues>;
  writeGuardrails(patch: Partial<GuardrailValues>): Promise<GuardrailValues>;
  readRhythm(category: string): Promise<RhythmRecord | null>;
  writeRhythm(
    category: string,
    policy: { due_offsets: { days_before: number; max_nudges: number }[]; cooldown_hours: number },
  ): Promise<RhythmRecord>;

  ingestSignal(input: { signalType: string; payload: Record<string, unknown>; occurredAt: Date | string }): Promise<void>;
  latestContext(): Promise<Record<string, unknown> | null>;

  listMemories(filter?: MemoryFilter): Promise<MemoryRecord[]>;
  upsertMemory(input: {
    key?: string | null;
    memory_type?: string;
    content: string;
    scope?: string;
    salience?: { level?: number } | null;
    expires_at?: string | null;
  }): Promise<MemoryRecord>;
  restoreMemory(record: MemoryRecord): Promise<MemoryRecord>;
  deleteMemory(target: { id?: string; key?: string }): Promise<MemoryRecord | null>;

  recordAction(input: ActionInput): Promise<string>;
  getAction(actionId: string): Promise<ActionRecord | null>;
  markAction(actionId: string, status: string): Promise<void>;
  recordAgentCall(input: AgentCallInput): Promise<void>;
  listAgentCalls(sinceIso: string, limit?: number): Promise<Record<string, unknown>[]>;

  readProfile(): Promise<ProfileRecord>;
  writeProfile(patch: { nickname?: string; timezone?: string }): Promise<ProfileRecord>;
  exportDump(): Promise<UserDump>;
  importDump(dump: UserDump): Promise<{ tables: number; rows: number }>;
  behaviorSnapshot(): Promise<BehaviorSnapshot>;
  listBehaviorEvents(input: { after: number; limit?: number }): Promise<BehaviorEventPage>;
  handoff(input: HandoffInput): Promise<HandoffReceipt>;
  handoffReceipt(sourceProduct: string, sourceItemId: string): Promise<HandoffReceipt | null>;
  privacyDeleteHandoff(input: HandoffDeleteInput): Promise<HandoffReceipt>;
  deleteAllData(): Promise<{ deleted_commitments: number; deleted_signals: number }>;
}
