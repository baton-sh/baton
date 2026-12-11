import {
  createLogger, parseSlashCommands,
  type ActionExecutionOptions, type ActionExecutionResult, type BatonStore,
  type ChannelAction, type ChannelDoctorReport, type ChannelEnvelope, type ChannelPlugin,
  type ChannelScanOptions, type ChannelScanResult, type LarkChannelConfig, type Logger, type PolicyConfig,
} from "@baton-sh/core";
import { LarkBaseAdapter } from "./adapters/base.js";
import { LarkCalendarAdapter } from "./adapters/calendar.js";
import { LarkDocsAdapter } from "./adapters/docs.js";
import { LarkImAdapter } from "./adapters/im.js";
import { LarkTaskAdapter } from "./adapters/task.js";
import {
  errorText, LarkCliRunner, LarkMissingScopeError, larkObject, larkString, stringList, USER_SEND_SCOPE, USER_SEND_SCOPE_REMEDIATION,
  type LarkIdentity, type LarkRunner,
} from "./cli-runner.js";
import { LARK_EVENT_KEYS, LarkEventBus } from "./event-bus.js";
import { LARK_POLL_DOMAINS, LarkPollers, type LarkPollDomain } from "./pollers.js";
import { LarkWriteback, type LarkAdapters } from "./writeback.js";

export interface LarkChannelOptions {
  runner?: LarkRunner;
  logger?: Pick<Logger, "warn">;
  coldStartStrategy?: PolicyConfig["coldStartStrategy"];
}

type ChannelStore = Pick<BatonStore,
  "getWatermark" | "setWatermark" | "hasSeenEvent" | "markEventSeen" | "isOwnSentMessage" | "recordSentMessage"
>;

interface UserIdentity {
  openId?: string;
  name?: string;
  mode: LarkIdentity;
  tokenStatus?: string;
}

interface ChannelSession {
  onEvent: (event: ChannelEnvelope) => Promise<void>;
  start: Promise<void>;
  timers: Set<NodeJS.Timeout>;
  polls: Set<Promise<void>>;
}

async function whoami(runner: LarkRunner, identity: LarkIdentity): Promise<UserIdentity> {
  const status = await runner.runData<Record<string, unknown>>(["whoami"], { identity });
  const user = larkObject(status?.onBehalfOf ?? status?.on_behalf_of ?? status?.user) ?? status;
  return {
    openId: larkString(user?.openId ?? user?.open_id ?? user?.id),
    name: larkString(user?.userName ?? user?.user_name ?? user?.name),
    mode: identity,
    tokenStatus: larkString(status?.tokenStatus ?? status?.token_status),
  };
}

async function authStatus(runner: LarkRunner, identity: LarkIdentity) {
  const raw = await runner.runData<Record<string, unknown>>(["auth", "status"], { identity });
  const identities = larkObject(raw?.identities);
  const status = larkObject(identities?.[identity] ?? raw?.[identity]) ?? (identities ? {} : raw);
  return {
    openId: larkString(status?.openId ?? status?.open_id),
    available: typeof status?.available === "boolean" ? status.available : undefined,
    tokenStatus: larkString(status?.tokenStatus ?? status?.token_status ?? status?.status),
    scopes: stringList(status?.scopes ?? status?.scope),
  };
}

export class LarkChannel implements ChannelPlugin {
  readonly kind = "lark";
  readonly displayName = "Feishu / Lark";

  private readonly runner: LarkRunner;
  private readonly logger: Pick<Logger, "warn">;
  private readonly identity: LarkIdentity;
  private readonly adapters: LarkAdapters;
  private readonly pollers: LarkPollers;
  private readonly eventBus: LarkEventBus;
  private readonly writeback: LarkWriteback;
  private readonly deliveries = new Map<string, Promise<boolean>>();
  private readonly outbound = new Set<Promise<unknown>>();
  private selfOpenId?: string;
  private resolvingIdentity?: Promise<void>;
  private lastIdentityAttemptAt = 0;
  private session?: ChannelSession;
  private stopping?: Promise<void>;

  constructor(
    private readonly config: LarkChannelConfig,
    private readonly store: ChannelStore,
    options: LarkChannelOptions = {},
  ) {
    this.identity = config.identity ?? "user";
    this.runner = options.runner ?? new LarkCliRunner(config);
    this.logger = options.logger ?? createLogger("channel-lark");
    this.adapters = {
      im: new LarkImAdapter(this.runner),
      calendar: new LarkCalendarAdapter(this.runner),
      docs: new LarkDocsAdapter(this.runner),
      task: new LarkTaskAdapter(this.runner),
      base: new LarkBaseAdapter(this.runner),
    };
    this.pollers = new LarkPollers(config, store, this.adapters, () =>
      this.selfOpenId ?? (this.identity === "user" ? config.ownerOpenId : undefined), options.coldStartStrategy);
    this.eventBus = new LarkEventBus(this.runner, this.identity, (warning) => this.logger.warn(warning));
    this.writeback = new LarkWriteback(this.adapters, config);
  }

  async start(onEvent: ChannelSession["onEvent"]): Promise<void> {
    if (!this.config.enabled) return;
    if (this.stopping) await this.stopping;
    if (this.session) return this.session.start;
    const session: ChannelSession = { onEvent, start: Promise.resolve(), timers: new Set(), polls: new Set() };
    this.session = session;
    session.start = this.startSession(session);
    return session.start;
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    for (const timer of session.timers) clearTimeout(timer);
    this.stopping = Promise.all([this.eventBus.stop(), ...session.polls]).then(() => {});
    try {
      await this.stopping;
    } finally {
      this.stopping = undefined;
    }
  }

  async scan(options: ChannelScanOptions = {}): Promise<ChannelScanResult> {
    const warnings: string[] = [];
    const requested = options.domains?.length ? options.domains : ["all"];
    const scannedDomains = LARK_POLL_DOMAINS.filter((domain) => requested.includes("all") || requested.includes(domain));
    for (const domain of new Set(requested)) {
      if (domain !== "all" && !LARK_POLL_DOMAINS.some((name) => name === domain)) warnings.push(`Unknown Lark domain: ${errorText(domain)}`);
    }
    if (!this.config.enabled || scannedDomains.length === 0) {
      if (!this.config.enabled) warnings.push("Lark channel is disabled");
      return { channel: this.kind, scannedDomains: [], eventsFound: 0, events: [], warnings };
    }

    await this.resolveIdentity().catch((error: unknown) => warnings.push(errorText(error)));
    // When the daemon passes options.onEvent on non-dry-run scans, deliver each event before
    // the poller commits its watermark so crashes never lose uningested events.
    const result = await this.pollers.scan(scannedDomains, options.dryRun === true, async (event) => {
      if (!(await this.accepts(event))) return false;
      if (options.dryRun !== true && options.onEvent) {
        await options.onEvent(event);
      }
      return true;
    });
    return { channel: this.kind, scannedDomains, eventsFound: result.events.length, events: result.events,
      warnings: [...warnings, ...result.warnings] };
  }

  async executeAction(action: ChannelAction, options: ActionExecutionOptions = {}): Promise<ActionExecutionResult> {
    if (!this.config.enabled) return { ok: false, error: "Lark channel is disabled" };
    return this.trackWrite(async () => {
      const result = await this.writeback.execute(action, options);
      if (result.externalMessageId) this.rememberSent(result.externalMessageId, action.targetRef);
      return result;
    });
  }

  async sendNotification(text: string): Promise<boolean> {
    if (!this.config.enabled || !text.trim()) return false;
    return this.trackWrite(async () => {
      try {
        const status = await authStatus(this.runner, "user");
        if (status.available === false || !status.scopes.includes(USER_SEND_SCOPE)) return false;
        const owner = this.config.ownerOpenId ?? status.openId ??
          (this.identity === "user" ? this.selfOpenId : undefined) ?? (await whoami(this.runner, "user")).openId;
        if (!owner) return false;
        const sent = await this.adapters.im.sendMessage({ userId: owner, text }, { identity: "user" });
        const id = larkString((larkObject(sent?.message) ?? sent)?.message_id);
        if (id) this.rememberSent(id, owner);
        return true;
      } catch (error) {
        this.logger.warn(errorText(error));
        return false;
      }
    });
  }

  async doctor(): Promise<ChannelDoctorReport> {
    const report: ChannelDoctorReport = {
      channel: this.kind, enabled: this.config.enabled, healthy: !this.config.enabled, warnings: [], remediation: [],
    };
    if (!this.config.enabled) return report;

    const [version, auth, identity, probes] = await Promise.allSettled([
      this.runner.version(),
      authStatus(this.runner, "user"),
      whoami(this.runner, "user"),
      this.config.eventBusEnabled ? Promise.all(LARK_EVENT_KEYS.map((key) => this.eventBus.probe(key))) : [],
    ] as const);

    if (version.status === "rejected") report.warnings.push(`Version: ${errorText(version.reason)}`);
    if (auth.status === "rejected") report.warnings.push(`Auth status: ${errorText(auth.reason)}`);
    const hasUserSendScope = auth.status === "fulfilled" && auth.value.scopes.includes(USER_SEND_SCOPE);
    if (auth.status === "fulfilled" && !hasUserSendScope) {
      report.warnings.push(`Missing Lark scope ${USER_SEND_SCOPE}`);
      report.remediation.push(USER_SEND_SCOPE_REMEDIATION);
    } else if (auth.status === "rejected" && auth.reason instanceof LarkMissingScopeError &&
      auth.reason.missingScopes.includes(USER_SEND_SCOPE)) {
      report.remediation.push(USER_SEND_SCOPE_REMEDIATION);
    }
    if (auth.status === "fulfilled" && auth.value.available === false) {
      report.warnings.push("Lark user authentication is unavailable");
    }

    if (identity.status === "fulfilled" && identity.value.openId) {
      report.identity = { id: identity.value.openId, name: identity.value.name ?? "", mode: identity.value.mode };
    } else {
      report.warnings.push(identity.status === "rejected"
        ? `Identity: ${errorText(identity.reason)}` : "Lark whoami returned no user identifier");
    }
    if (probes.status === "fulfilled") {
      for (const probe of probes.value) {
        if (probe.status !== "ready") report.warnings.push(`${probe.eventKey}: ${probe.hint ?? probe.status}`);
      }
    } else report.warnings.push(`Event probe: ${errorText(probes.reason)}`);
    report.details = {
      version: version.status === "fulfilled" ? version.value : undefined,
      tokenStatus: auth.status === "fulfilled" ? auth.value.tokenStatus : undefined,
      hasUserSendScope,
      eventBusEnabled: this.config.eventBusEnabled,
      eventProbes: probes.status === "fulfilled" ? probes.value : [],
    };
    report.healthy = report.warnings.length === 0;
    return report;
  }

  private async startSession(session: ChannelSession): Promise<void> {
    this.selfOpenId = undefined;
    await this.resolveIdentity().catch((error: unknown) => this.logger.warn(errorText(error)));
    if (this.session !== session) return;

    const realtime = this.config.eventBusEnabled ? this.eventBus.start(async (key, raw) => {
      await this.ensureIdentity();
      const event = await this.pollers.fromRealtime(key, raw);
      if (event) await this.deliver(session, event);
    }) : undefined;
    const initial = this.poll(session, [...LARK_POLL_DOMAINS]);
    await Promise.all([realtime, initial]);
    if (this.session !== session) return;
    for (const domain of LARK_POLL_DOMAINS) this.schedule(session, domain);
  }

  private schedule(session: ChannelSession, domain: LarkPollDomain): void {
    const seconds = this.config.pollIntervals[`${domain}Seconds`];
    if (!(seconds > 0)) return;
    const timer = setTimeout(() => {
      session.timers.delete(timer);
      if (this.session !== session) return;
      void this.poll(session, [domain]).then(() => {
        if (this.session === session) this.schedule(session, domain);
      });
    }, seconds * 1_000);
    timer.unref();
    session.timers.add(timer);
  }

  private poll(session: ChannelSession, domains: LarkPollDomain[]): Promise<void> {
    const work = this.ensureIdentity().then(() => this.pollers.scan(domains, false, async (event) => {
      if (this.session !== session) throw new Error("Lark polling stopped before delivery");
      return this.deliver(session, event);
    })).then(({ warnings }) => {
      if (this.session === session) for (const warning of warnings) this.logger.warn(warning);
    });
    session.polls.add(work);
    void work.then(() => session.polls.delete(work), () => session.polls.delete(work));
    return work;
  }

  private async ensureIdentity(): Promise<void> {
    if (this.selfOpenId) return;
    const now = Date.now();
    if (now - this.lastIdentityAttemptAt < 30_000) return;
    this.lastIdentityAttemptAt = now;
    await this.resolveIdentity().catch((error: unknown) => this.logger.warn(errorText(error)));
  }

  private resolveIdentity(): Promise<void> {
    if (this.selfOpenId) return Promise.resolve();
    if (this.resolvingIdentity) return this.resolvingIdentity;
    this.lastIdentityAttemptAt = Date.now();
    const task = whoami(this.runner, this.identity).then((identity) => {
      if (!identity.openId) throw new Error("Lark whoami returned no identifier");
      this.selfOpenId = identity.openId;
    }).finally(() => { this.resolvingIdentity = undefined; });
    this.resolvingIdentity = task;
    return task;
  }

  private async accepts(event: ChannelEnvelope): Promise<boolean> {
    if (!this.selfOpenId) await this.ensureIdentity();
    if (event.isSelf) {
      const owner = this.config.ownerOpenId ?? this.selfOpenId;
      const isOwnerCommand = this.identity === "user" && event.senderId === owner &&
        (event.domain === "im_dm" || event.domain === "im_group") && parseSlashCommands(event.text).length > 0;
      if (!isOwnerCommand) return false;
    }
    const id = larkString(event.meta.messageId ?? event.meta.replyId);
    if (id && this.outbound.size) await Promise.allSettled([...this.outbound]);
    return (!id || !this.store.isOwnSentMessage(this.kind, id)) && !this.store.hasSeenEvent(event.eventId);
  }

  private async deliver(session: ChannelSession, event: ChannelEnvelope): Promise<boolean> {
    if (this.session !== session) return false;
    const pending = this.deliveries.get(event.eventId);
    if (pending) {
      await pending;
      return false;
    }
    const delivery = this.deliverOnce(session, event);
    this.deliveries.set(event.eventId, delivery);
    try {
      return await delivery;
    } finally {
      this.deliveries.delete(event.eventId);
    }
  }

  private async deliverOnce(session: ChannelSession, event: ChannelEnvelope): Promise<boolean> {
    if (!await this.accepts(event)) return false;
    if (this.session !== session) throw new Error("Lark channel stopped before delivery");
    await session.onEvent(event);
    if (!this.store.hasSeenEvent(event.eventId)) this.store.markEventSeen(event.eventId, this.kind, event.sourceRef);
    return true;
  }

  private trackWrite<T>(write: () => Promise<T>): Promise<T> {
    const result = Promise.resolve().then(write);
    this.outbound.add(result);
    void result.then(() => this.outbound.delete(result), () => this.outbound.delete(result));
    return result;
  }

  private rememberSent(id: string, target: string): void {
    try {
      this.store.recordSentMessage(this.kind, id, target);
    } catch (error) {
      this.logger.warn(`Unable to record a sent Lark message: ${errorText(error)}`);
    }
  }
}
