import type {
  ApprovalRecord,
  ApprovalStatus,
  ChannelAction,
  ChannelPlugin,
  PolicyMode,
} from "../types/channels.js";
import type { PolicyConfig } from "../types/config.js";
import type { BatonStore } from "../types/store.js";
import { newId } from "../utils/idempotency.js";
import { redactSecrets } from "../utils/redaction.js";
import { addHoursIso, addMinutesIso, isExpired, nowIso } from "../utils/time.js";

interface ActionContext {
  issueNumber?: number;
  runId?: string;
  actor?: string;
}

interface ApproveOptions {
  actor?: string;
  editedText?: string;
  confirmHighRisk?: boolean;
}

const PAUSED_NOTE = "Outbound actions are paused.";
const OBSERVE_ONLY_NOTE = "Policy mode is observe_only; outbound actions are disabled.";
const QUOTA_NOTE = "Hourly outbound quota reached.";
const CONFIRM_NOTE = "Explicit confirmation is required. Set confirmHighRisk to true.";
const quotaReservations = new WeakMap<BatonStore, Map<string, number>>();

export class PolicyBroker {
  private mode: PolicyMode;
  private paused = false;
  private readonly channels: Map<string, ChannelPlugin>;
  private readonly inFlight: Map<string, number>;

  constructor(
    private readonly config: PolicyConfig,
    private readonly store: BatonStore,
    channels: Iterable<ChannelPlugin>,
  ) {
    this.mode = config.mode;
    this.channels = new Map(Array.from(channels, (channel) => [channel.kind, channel]));
    this.inFlight = quotaReservations.get(store) ?? new Map();
    quotaReservations.set(store, this.inFlight);
  }

  setMode(mode: PolicyMode): void {
    this.mode = mode;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  list(status?: ApprovalStatus | "all"): ApprovalRecord[] {
    return this.store.listApprovals(status).map((approval) => this.normalize(approval));
  }

  async propose(action: ChannelAction, context: ActionContext = {}): Promise<ApprovalRecord> {
    const at = nowIso();
    const destructiveDocUpdate =
      action.actionType === "docs.update" &&
      typeof action.payload.command === "string" &&
      ["overwrite", "block_delete"].includes(action.payload.command);
    const highRisk = Boolean(
      action.highRisk ||
      this.config.highRiskActions.includes(action.actionType) ||
      (destructiveDocUpdate &&
        (this.config.highRiskActions.includes("docs.overwrite") ||
          this.config.highRiskActions.includes("docs.update") ||
          action.payload.command === "overwrite" ||
          action.payload.command === "block_delete")),
    );
    const editableField = action.editableField ?? "text";
    const editableText = action.editableText ??
      (typeof action.payload[editableField] === "string" ? action.payload[editableField] as string : undefined);
    const signedText = editableText === undefined ? undefined : this.sign(editableText);
    const hold = this.holdReason(action.channel);
    const approval = this.store.createApproval({
      id: newId("approval"),
      issueNumber: context.issueNumber,
      runId: context.runId,
      channel: action.channel,
      actionType: action.actionType,
      targetRef: action.targetRef,
      targetSummary: action.targetSummary,
      payload: signedText === undefined ? action.payload : { ...action.payload, [editableField]: signedText },
      previewText: editableText !== undefined && action.previewText === editableText ? signedText! : action.previewText,
      editableText: signedText,
      editableField: action.editableField,
      highRisk,
      requiresConfirm: Boolean(action.requiresConfirm),
      status: "pending",
      expiresAt: addMinutesIso(at, this.config.approvalTtlMinutes),
      errorMessage: hold,
      createdAt: at,
    });
    this.audit(approval, "propose", context.actor ?? "system", true, hold ?? "Proposed outbound action");

    if (!hold && !highRisk && !approval.requiresConfirm && (this.mode === "semi_auto" || this.mode === "auto_safe")) {
      return (await this.approve(approval.id, { actor: context.actor ?? "system" })) ?? approval;
    }
    return approval;
  }

  async approve(approvalId: string, options: ApproveOptions = {}): Promise<ApprovalRecord | null> {
    const stored = this.store.getApproval(approvalId);
    if (!stored || stored.status !== "pending") return null;
    const approval = this.normalize(stored);
    if (isExpired(approval.expiresAt)) {
      return this.store.transitionApprovalCas(approvalId, "pending", "expired");
    }
    const actor = options.actor ?? "human";
    const hold = this.holdReason(approval.channel) ??
      ((approval.highRisk || approval.requiresConfirm) && options.confirmHighRisk !== true ? CONFIRM_NOTE : undefined);
    if (hold) {
      const pending = this.store.transitionApprovalCas(approvalId, "pending", "pending", { errorMessage: hold });
      if (pending) this.audit(pending, "approve", actor, false, hold);
      return pending && this.normalize(pending);
    }

    const editedText = options.editedText === undefined ? undefined : this.sign(options.editedText);
    const payload = editedText === undefined ? approval.payload :
      { ...approval.payload, [approval.editableField ?? "text"]: editedText };
    const claimed = this.store.transitionApprovalCas(approvalId, "pending", "approved", {
      decidedBy: actor,
      decidedAt: nowIso(),
      editableText: editedText ?? approval.editableText,
      payload,
    });
    if (!claimed) return null;

    const channel = this.channels.get(approval.channel);
    this.inFlight.set(approval.channel, (this.inFlight.get(approval.channel) ?? 0) + 1);
    try {
      if (!channel) return this.fail(claimed, actor, "Channel is unavailable.");
      let result;
      try {
        result = await channel.executeAction({
          channel: approval.channel,
          actionType: approval.actionType,
          targetRef: approval.targetRef,
          targetSummary: approval.targetSummary,
          payload,
          previewText: editedText ?? approval.previewText,
          editableText: editedText ?? approval.editableText,
          editableField: approval.editableField,
          highRisk: approval.highRisk,
          requiresConfirm: approval.requiresConfirm,
        }, {
          confirmed: options.confirmHighRisk === true ? true : undefined,
          editedText,
        });
      } catch (error) {
        return this.fail(claimed, actor, error instanceof Error ? redactSecrets(error.message) : "Channel execution failed.");
      }

      if (result.requiresConfirm && options.confirmHighRisk !== true) {
        // The result field persists the gate in stores that only support the base CAS patch fields.
        const patch = { requiresConfirm: true, result: { requiresConfirm: true }, errorMessage: CONFIRM_NOTE };
        const pending = this.store.transitionApprovalCas(approvalId, "approved", "pending", patch);
        if (pending) this.audit(pending, "approve", actor, false, CONFIRM_NOTE);
        return pending && this.normalize(pending);
      }
      if (!result.ok || result.requiresConfirm) {
        return this.fail(claimed, actor, redactSecrets(result.error ?? "Channel execution failed."));
      }

      if (result.externalMessageId) {
        this.store.recordSentMessage(approval.channel, result.externalMessageId, approval.targetRef);
      } else {
        const key = this.outboundQuotaKey(approval.channel);
        const sent = this.outboundWithoutId(approval.channel, addHoursIso(nowIso(), -1));
        this.store.setKv(key, [...sent, nowIso()].join("\n"));
      }
      const executed = this.store.transitionApprovalCas(approvalId, "approved", "executed", {
        result: { ...result.output, ...(result.externalMessageId ? { externalMessageId: result.externalMessageId } : {}) },
        errorMessage: "",
      });
      if (executed) this.audit(executed, "execute", actor, true, "Executed outbound action");
      return executed;
    } finally {
      const remaining = (this.inFlight.get(approval.channel) ?? 1) - 1;
      if (remaining) this.inFlight.set(approval.channel, remaining);
      else this.inFlight.delete(approval.channel);
    }
  }

  reject(approvalId: string, actor = "human"): ApprovalRecord | null {
    const rejected = this.store.transitionApprovalCas(approvalId, "pending", "rejected", {
      decidedBy: actor,
      decidedAt: nowIso(),
    });
    if (rejected) this.audit(rejected, "reject", actor, true, "Rejected outbound action");
    return rejected && this.normalize(rejected);
  }

  expireStale(): number {
    return this.store.expirePendingApprovals(nowIso());
  }

  private normalize(approval: ApprovalRecord): ApprovalRecord {
    return approval.result?.requiresConfirm === true && !approval.requiresConfirm
      ? { ...approval, requiresConfirm: true }
      : approval;
  }

  private sign(text: string): string {
    const suffix = this.config.signatureSuffix?.replace(/^\r?\n+/, "");
    if (!suffix || text.trimEnd().endsWith(suffix.trimEnd())) return text;
    return text ? text + "\n\n" + suffix : suffix;
  }

  private holdReason(channel: string): string | undefined {
    if (this.paused) return PAUSED_NOTE;
    if (this.mode === "observe_only") return OBSERVE_ONLY_NOTE;
    const since = addHoursIso(nowIso(), -1);
    const sent = this.store.countOutboundSince(channel, since) + this.outboundWithoutId(channel, since).length;
    if (sent + (this.inFlight.get(channel) ?? 0) >= this.config.maxOutboundPerHour) return QUOTA_NOTE;
    return undefined;
  }

  private outboundQuotaKey(channel: string): string {
    return "outbound-without-message-id:" + channel;
  }

  private outboundWithoutId(channel: string, since: string): string[] {
    return (this.store.getKv(this.outboundQuotaKey(channel)) ?? "").split("\n").filter((at) => at >= since);
  }

  private fail(approval: ApprovalRecord, actor: string, errorMessage: string): ApprovalRecord | null {
    const failed = this.store.transitionApprovalCas(approval.id, "approved", "failed", { errorMessage });
    if (failed) this.audit(failed, "execute", actor, false, errorMessage);
    return failed && this.normalize(failed);
  }

  private audit(approval: ApprovalRecord, action: string, actor: string, ok: boolean, summary: string): void {
    this.store.addAudit({
      category: "approval",
      action,
      actor,
      ok,
      summary,
      meta: { approvalId: approval.id, issueNumber: approval.issueNumber, channel: approval.channel },
    });
  }
}
