// =====================================================================
// EA MONITOR (dead-man's switch for MT5 Expert Advisors)
//
// Each running EA chart POSTs a heartbeat every ~60 s. This Durable Object
// keeps the last-seen state of every terminal and chart and uses its alarm
// to notice silence: when every chart of a terminal goes quiet the PC, MT5 or
// its internet is down, and a Telegram alert is sent (plus reminders). When a
// heartbeat arrives again a recovery message is sent with the downtime.
//
// It deliberately does not use PostgreSQL, so alerts still work when the
// database or Hyperdrive is unavailable.
// =====================================================================

export interface EaMonitorEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  EA_STALE_SECONDS?: string;
  EA_DOWN_REMINDER_MINUTES?: string;
  EA_DOWN_MAX_REMINDERS?: string;
  EA_BROKER_DISCONNECT_SECONDS?: string;
  EA_TIMEZONE?: string;
}

export interface EaHeartbeat {
  terminal: string;
  instance: string;
  symbol?: string;
  magic?: number | string;
  version?: string;
  mode?: string;
  interval_sec?: number;
  account_login?: number | string;
  account_server?: string;
  account_company?: string;
  currency?: string;
  balance?: number;
  equity?: number;
  margin_level?: number;
  floating?: number;
  positions?: number;
  broker_connected?: boolean;
  disconnected_sec?: number;
  trade_allowed?: boolean;
}

export type EaEventKind =
  | "start"
  | "stop"
  | "trade_open"
  | "trade_close"
  | "alert"
  | "info";

export interface EaEvent {
  terminal: string;
  instance: string;
  symbol?: string;
  magic?: number | string;
  kind: EaEventKind;
  text?: string;
  reason?: number;
}

interface InstanceState {
  id: string;
  symbol: string;
  magic: string;
  version: string;
  mode: string;
  intervalSec: number;
  lastSeen: number;
  status: "up" | "down";
  positions: number;
  floating: number | null;
}

interface TerminalState {
  name: string;
  login: string;
  server: string;
  company: string;
  currency: string;
  balance: number | null;
  equity: number | null;
  marginLevel: number | null;
  firstSeen: number;
  lastSeen: number;
  status: "up" | "down";
  downSince: number | null;
  remindersSent: number;
  nextReminderAt: number | null;
  brokerAlerted: boolean;
  tradeAlerted: boolean;
  instances: Record<string, InstanceState>;
}

interface Outbox {
  lines: string[];
  flushAt: number;
}

interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface MonitorState {
  storage: Storage;
  blockConcurrencyWhile?<T>(fn: () => Promise<T>): Promise<T>;
}

// MQL5 ENUM_DEINIT_REASON codes
const REASON_PROGRAM = 0;
const REASON_REMOVE = 1;
const REASON_RECOMPILE = 2;
const REASON_CHARTCHANGE = 3;
const REASON_CHARTCLOSE = 4;
const REASON_PARAMETERS = 5;
const REASON_ACCOUNT = 6;
const REASON_TEMPLATE = 7;
const REASON_INITFAILED = 8;
const REASON_CLOSE = 9;

const QUIET_REASONS = new Set([
  REASON_RECOMPILE,
  REASON_CHARTCHANGE,
  REASON_PARAMETERS,
  REASON_TEMPLATE
]);
const DETACH_REASONS = new Set([REASON_REMOVE, REASON_CHARTCLOSE]);

const OUTBOX_DELAY_MS = 15_000;
const MAX_TEXT = 1000;
const MAX_TERMINALS = 20;
const MAX_INSTANCES = 50;

const EVENT_KINDS: EaEventKind[] = [
  "start",
  "stop",
  "trade_open",
  "trade_close",
  "alert",
  "info"
];

// ---------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------

const cleanId = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > max || /[\u0000-\u001f]/.test(s)) return null;
  return s;
};

const optNumber = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

const optString = (v: unknown, max = 64): string =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").slice(0, max) : "";

const magicText = (v: unknown): string =>
  typeof v === "number" && Number.isFinite(v)
    ? String(Math.trunc(v))
    : optString(v, 24);

export function parseHeartbeat(body: any): EaHeartbeat | null {
  if (!body || typeof body !== "object") return null;
  const terminal = cleanId(body.terminal, 64);
  const instance = cleanId(body.instance, 96);
  if (!terminal || !instance) return null;
  return { ...body, terminal, instance };
}

export function parseEvent(body: any): EaEvent | null {
  if (!body || typeof body !== "object") return null;
  const terminal = cleanId(body.terminal, 64);
  const instance = cleanId(body.instance, 96);
  if (!terminal || !instance) return null;
  if (!EVENT_KINDS.includes(body.kind)) return null;
  return {
    terminal,
    instance,
    kind: body.kind,
    symbol: optString(body.symbol, 32),
    magic: magicText(body.magic),
    text: optString(body.text, MAX_TEXT),
    reason: optNumber(body.reason) ?? undefined
  };
}

// ---------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function formatDuration(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60_000));
  if (totalMin < 1) return "<1 menit";
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d} hari`);
  if (h) parts.push(`${h} jam`);
  if (m) parts.push(`${m} menit`);
  return parts.join(" ");
}

const money = (v: number | null, cur: string) =>
  v === null ? "-" : `${v.toFixed(2)}${cur ? " " + cur : ""}`;

function readNumber(raw: string | undefined, fallback: number, min: number) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

// ---------------------------------------------------------------------
// Durable Object
// ---------------------------------------------------------------------

export class EaMonitor {
  state: MonitorState;
  env: EaMonitorEnv;
  now: () => number = () => Date.now();
  sendTelegram: (text: string) => Promise<boolean>;

  constructor(state: MonitorState, env: EaMonitorEnv) {
    this.state = state;
    this.env = env;
    this.sendTelegram = (text) => sendTelegramMessage(env, text);
  }

  // ----- config -----
  get staleMs() {
    return readNumber(this.env.EA_STALE_SECONDS, 180, 30) * 1000;
  }
  get reminderMs() {
    return readNumber(this.env.EA_DOWN_REMINDER_MINUTES, 30, 0) * 60_000;
  }
  get maxReminders() {
    return readNumber(this.env.EA_DOWN_MAX_REMINDERS, 3, 0);
  }
  get brokerDisconnectSec() {
    return readNumber(this.env.EA_BROKER_DISCONNECT_SECONDS, 120, 0);
  }

  instanceStaleMs(inst: InstanceState) {
    return Math.max(this.staleMs, inst.intervalSec * 3 * 1000);
  }

  timeText(ms: number): string {
    try {
      return new Intl.DateTimeFormat("id-ID", {
        timeZone: this.env.EA_TIMEZONE || "Asia/Jakarta",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZoneName: "short"
      }).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
    }
  }

  // ----- storage -----
  async load(): Promise<Record<string, TerminalState>> {
    return (await this.state.storage.get<Record<string, TerminalState>>("terminals")) ?? {};
  }
  async save(terminals: Record<string, TerminalState>) {
    await this.state.storage.put("terminals", terminals);
  }
  async loadOutbox(): Promise<Outbox> {
    return (await this.state.storage.get<Outbox>("outbox")) ?? { lines: [], flushAt: 0 };
  }
  async queue(line: string) {
    const box = await this.loadOutbox();
    if (box.lines.length === 0) box.flushAt = this.now() + OUTBOX_DELAY_MS;
    if (box.lines.length < 60) box.lines.push(line);
    await this.state.storage.put("outbox", box);
  }

  // ----- HTTP entry -----
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/heartbeat") {
        const hb = parseHeartbeat(await request.json().catch(() => null));
        if (!hb) return Response.json({ error: "terminal and instance are required" }, { status: 422 });
        return Response.json(await this.heartbeat(hb));
      }
      if (request.method === "POST" && url.pathname === "/event") {
        const ev = parseEvent(await request.json().catch(() => null));
        if (!ev) return Response.json({ error: "Invalid EA event" }, { status: 422 });
        return Response.json(await this.event(ev));
      }
      if (request.method === "GET" && url.pathname === "/status") {
        return Response.json(await this.status());
      }
      if (request.method === "POST" && url.pathname === "/test") {
        const sent = await this.sendTelegram(
          "🔔 <b>Tes EA Monitor</b>\nNotifikasi Telegram dari AI Trading WarRoom berfungsi."
        );
        return Response.json({ ok: sent, telegram_sent: sent }, { status: sent ? 200 : 502 });
      }
      if (request.method === "POST" && url.pathname === "/telegram") {
        const update = await request.json().catch(() => null);
        await this.telegramUpdate(update);
        return Response.json({ ok: true });
      }
    } catch (err) {
      console.error("EA_MONITOR_FAILURE", err instanceof Error ? err.message : String(err));
      return Response.json({ error: "EA monitor failure" }, { status: 500 });
    }
    return new Response("Not found", { status: 404 });
  }

  // ----- heartbeat -----
  async heartbeat(hb: EaHeartbeat) {
    const now = this.now();
    const terminals = await this.load();
    let t = terminals[hb.terminal];
    const alerts: string[] = [];

    if (!t) {
      if (Object.keys(terminals).length >= MAX_TERMINALS) {
        return { accepted: false, error: "Too many terminals" };
      }
      t = terminals[hb.terminal] = {
        name: hb.terminal,
        login: "",
        server: "",
        company: "",
        currency: "",
        balance: null,
        equity: null,
        marginLevel: null,
        firstSeen: now,
        lastSeen: now,
        status: "up",
        downSince: null,
        remindersSent: 0,
        nextReminderAt: null,
        brokerAlerted: false,
        tradeAlerted: false,
        instances: {}
      };
      await this.queue(`🟢 Terminal <b>${escapeHtml(t.name)}</b> mulai dipantau.`);
    }

    let inst = t.instances[hb.instance];
    if (!inst) {
      if (Object.keys(t.instances).length >= MAX_INSTANCES) {
        return { accepted: false, error: "Too many EA instances" };
      }
      inst = t.instances[hb.instance] = {
        id: hb.instance,
        symbol: "",
        magic: "",
        version: "",
        mode: "",
        intervalSec: 60,
        lastSeen: now,
        status: "up",
        positions: 0,
        floating: null
      };
    }

    // terminal recovered from a full outage
    if (t.status === "down") {
      const since = t.downSince ?? t.lastSeen;
      alerts.push(
        `✅ <b>PULIH: ${escapeHtml(t.name)} online lagi</b>\n` +
        `Mati sekitar ${formatDuration(now - since)} (heartbeat terakhir ${this.timeText(t.lastSeen)}).\n` +
        `Cek posisi & equity: ${money(optNumber(hb.equity), optString(hb.currency, 8) || t.currency)}`
      );
      t.status = "up";
      t.downSince = null;
      t.remindersSent = 0;
      t.nextReminderAt = null;
      for (const other of Object.values(t.instances)) {
        if (other.id !== inst.id && other.status === "down") {
          // give the other charts a full stale window to report back
          other.lastSeen = now;
          other.status = "up";
        }
      }
    } else if (inst.status === "down") {
      await this.queue(`▶️ EA ${escapeHtml(inst.symbol || inst.id)} (magic ${escapeHtml(inst.magic)}) aktif lagi.`);
    }

    inst.status = "up";
    inst.lastSeen = now;
    inst.symbol = optString(hb.symbol, 32) || inst.symbol;
    inst.magic = magicText(hb.magic) || inst.magic;
    inst.version = optString(hb.version, 16) || inst.version;
    inst.mode = optString(hb.mode, 32) || inst.mode;
    const interval = optNumber(hb.interval_sec);
    if (interval !== null) inst.intervalSec = Math.min(Math.max(interval, 10), 3600);
    inst.positions = Math.max(0, Math.trunc(optNumber(hb.positions) ?? inst.positions));
    inst.floating = optNumber(hb.floating) ?? inst.floating;

    t.lastSeen = now;
    if (hb.account_login !== undefined) t.login = optString(String(hb.account_login), 24);
    t.server = optString(hb.account_server) || t.server;
    t.company = optString(hb.account_company) || t.company;
    t.currency = optString(hb.currency, 8) || t.currency;
    t.balance = optNumber(hb.balance) ?? t.balance;
    t.equity = optNumber(hb.equity) ?? t.equity;
    t.marginLevel = optNumber(hb.margin_level) ?? t.marginLevel;

    // broker connection (PC alive but MT5 lost its trade server)
    if (hb.broker_connected === false) {
      const secs = optNumber(hb.disconnected_sec) ?? 0;
      if (!t.brokerAlerted && secs >= this.brokerDisconnectSec) {
        t.brokerAlerted = true;
        alerts.push(
          `🟠 <b>${escapeHtml(t.name)}: MT5 putus dari server broker</b>\n` +
          `Sudah ${formatDuration(secs * 1000)}. PC hidup, tapi EA tidak bisa trading. Cek internet / login akun.`
        );
      }
    } else if (hb.broker_connected === true && t.brokerAlerted) {
      t.brokerAlerted = false;
      alerts.push(`✅ ${escapeHtml(t.name)}: koneksi ke server broker pulih.`);
    }

    // AutoTrading button / EA permission
    if (hb.trade_allowed === false && !t.tradeAlerted) {
      t.tradeAlerted = true;
      alerts.push(
        `🟠 <b>${escapeHtml(t.name)}: AutoTrading MATI</b>\n` +
        `Tombol Algo Trading di MT5 nonaktif atau EA tidak diizinkan trading. EA tidak akan membuka/menutup posisi.`
      );
    } else if (hb.trade_allowed === true && t.tradeAlerted) {
      t.tradeAlerted = false;
      alerts.push(`✅ ${escapeHtml(t.name)}: AutoTrading aktif lagi.`);
    }

    await this.save(terminals);
    for (const msg of alerts) await this.sendTelegram(msg);
    await this.reschedule(terminals);
    return { accepted: true, status: t.status, alerts: alerts.length };
  }

  // ----- events from the EA -----
  async event(ev: EaEvent) {
    const terminals = await this.load();
    const t = terminals[ev.terminal];
    const inst = t?.instances[ev.instance];
    const label = `${escapeHtml(ev.symbol || inst?.symbol || ev.instance)}` +
      (ev.magic || inst?.magic ? ` #${escapeHtml(String(ev.magic || inst?.magic))}` : "");
    const head = `<b>[${escapeHtml(ev.terminal)}] ${label}</b>`;
    const text = escapeHtml(ev.text || "");
    let sent = false;

    switch (ev.kind) {
      case "start":
        await this.queue(`▶️ ${label} EA dijalankan${text ? ": " + text : ""}`);
        break;
      case "stop": {
        const reason = ev.reason ?? -1;
        if (QUIET_REASONS.has(reason)) break;
        if (DETACH_REASONS.has(reason)) {
          if (t && inst) {
            delete t.instances[ev.instance];
            await this.save(terminals);
            await this.reschedule(terminals);
          }
          await this.queue(`⏹ ${label} EA dilepas dari chart (tidak dipantau lagi).`);
          break;
        }
        const why =
          reason === REASON_CLOSE ? "MT5 ditutup / Windows shutdown" :
          reason === REASON_ACCOUNT ? "akun diganti / login ulang" :
          reason === REASON_INITFAILED ? "inisialisasi gagal" :
          reason === REASON_PROGRAM ? "EA berhenti sendiri" :
          `alasan ${reason}`;
        sent = await this.sendTelegram(
          `⚠️ ${head}\nEA berhenti: ${why}.${text ? "\n" + text : ""}\n` +
          `Bila tidak kembali dalam ${formatDuration(this.staleMs)}, akan ada peringatan MATI.`
        );
        break;
      }
      case "trade_open":
        sent = await this.sendTelegram(`🟦 ${head}\n${text}`);
        break;
      case "trade_close":
        sent = await this.sendTelegram(`💰 ${head}\n${text}`);
        break;
      case "alert":
        sent = await this.sendTelegram(`🚨 ${head}\n${text}`);
        break;
      case "info":
        sent = await this.sendTelegram(`ℹ️ ${head}\n${text}`);
        break;
    }
    await this.ensureOutboxAlarm();
    return { accepted: true, telegram_sent: sent };
  }

  // ----- alarm: detect silence, send reminders, flush outbox -----
  async alarm() {
    const now = this.now();
    const terminals = await this.load();
    const messages: string[] = [];

    for (const t of Object.values(terminals)) {
      const list = Object.values(t.instances);
      if (list.length === 0) continue;

      if (t.status === "up") {
        const newlyDown: InstanceState[] = [];
        for (const inst of list) {
          if (inst.status === "up" && now - inst.lastSeen >= this.instanceStaleMs(inst)) {
            inst.status = "down";
            newlyDown.push(inst);
          }
        }
        if (list.every((i) => i.status === "down")) {
          t.status = "down";
          t.downSince = t.lastSeen;
          t.remindersSent = 0;
          t.nextReminderAt = this.reminderMs > 0 && this.maxReminders > 0
            ? now + this.reminderMs
            : null;
          messages.push(this.downMessage(t, now, false));
        } else if (newlyDown.length) {
          const names = newlyDown
            .map((i) => `${escapeHtml(i.symbol || i.id)} #${escapeHtml(i.magic)}`)
            .join(", ");
          messages.push(
            `⚠️ <b>${escapeHtml(t.name)}: EA berhenti mengirim heartbeat</b>\n` +
            `${names}\nTerminal masih hidup (chart lain aktif). Cek chart tersebut / tab Experts.`
          );
        }
      } else if (t.nextReminderAt !== null && now >= t.nextReminderAt) {
        t.remindersSent += 1;
        messages.push(this.downMessage(t, now, true));
        t.nextReminderAt = t.remindersSent < this.maxReminders ? now + this.reminderMs : null;
      }
    }

    await this.save(terminals);

    const box = await this.loadOutbox();
    if (box.lines.length && now >= box.flushAt) {
      messages.push(box.lines.join("\n"));
      await this.state.storage.put("outbox", { lines: [], flushAt: 0 });
    }

    for (const msg of messages) await this.sendTelegram(msg);
    await this.reschedule(terminals);
  }

  downMessage(t: TerminalState, now: number, reminder: boolean): string {
    const open = Object.values(t.instances).reduce((n, i) => n + i.positions, 0);
    const floating = Object.values(t.instances).reduce(
      (s, i) => s + (i.floating ?? 0), 0);
    const title = reminder
      ? `🔴 <b>MASIH MATI (${t.remindersSent}/${this.maxReminders}): ${escapeHtml(t.name)}</b>`
      : `🔴 <b>PC / MT5 MATI: ${escapeHtml(t.name)}</b>`;
    return (
      `${title}\n` +
      `Tidak ada heartbeat sejak ${this.timeText(t.lastSeen)} (${formatDuration(now - t.lastSeen)} lalu).\n` +
      `Kemungkinan: PC mati/hang, listrik, internet putus, atau MT5 tertutup.\n\n` +
      `Kondisi terakhir:\n` +
      `• Akun ${escapeHtml(t.login || "-")} ${escapeHtml(t.server)}\n` +
      `• Balance ${money(t.balance, t.currency)} | Equity ${money(t.equity, t.currency)}\n` +
      `• Posisi EA terbuka: ${open} (floating ${floating.toFixed(2)})\n` +
      (open > 0
        ? `⚠️ Ada posisi terbuka tanpa EA. Pantau dari MT5 di HP bila perlu.`
        : `Tidak ada posisi EA terbuka.`)
    );
  }

  // ----- status -----
  async status() {
    const now = this.now();
    const terminals = await this.load();
    return {
      ok: true,
      time: new Date(now).toISOString(),
      stale_seconds: this.staleMs / 1000,
      terminals: Object.values(terminals).map((t) => ({
        name: t.name,
        status: t.status,
        last_seen: new Date(t.lastSeen).toISOString(),
        age_seconds: Math.round((now - t.lastSeen) / 1000),
        account: t.login,
        server: t.server,
        balance: t.balance,
        equity: t.equity,
        broker_alert: t.brokerAlerted,
        autotrading_off: t.tradeAlerted,
        instances: Object.values(t.instances).map((i) => ({
          id: i.id,
          symbol: i.symbol,
          magic: i.magic,
          version: i.version,
          mode: i.mode,
          status: i.status,
          age_seconds: Math.round((now - i.lastSeen) / 1000),
          positions: i.positions,
          floating: i.floating
        }))
      }))
    };
  }

  statusText(now: number, terminals: Record<string, TerminalState>): string {
    const list = Object.values(terminals);
    if (!list.length) return "Belum ada EA yang mengirim heartbeat.";
    return list.map((t) => {
      const icon = t.status === "up" ? "🟢" : "🔴";
      const lines = Object.values(t.instances).map((i) =>
        `  ${i.status === "up" ? "•" : "✖"} ${escapeHtml(i.symbol)} #${escapeHtml(i.magic)} ` +
        `${escapeHtml(i.mode)} | posisi ${i.positions} | ${formatDuration(now - i.lastSeen)} lalu`
      );
      return (
        `${icon} <b>${escapeHtml(t.name)}</b> (${t.status === "up" ? "ONLINE" : "MATI"})\n` +
        `Akun ${escapeHtml(t.login)} | Bal ${money(t.balance, t.currency)} | Eq ${money(t.equity, t.currency)}` +
        (t.marginLevel ? ` | ML ${t.marginLevel.toFixed(0)}%` : "") + "\n" +
        (t.brokerAlerted ? "  🟠 putus dari broker\n" : "") +
        (t.tradeAlerted ? "  🟠 AutoTrading mati\n" : "") +
        (lines.length ? lines.join("\n") : "  (tidak ada chart dipantau)")
      );
    }).join("\n\n");
  }

  async telegramUpdate(update: any) {
    const msg = update?.message;
    const chatId = msg?.chat?.id;
    if (chatId === undefined || String(chatId) !== String(this.env.TELEGRAM_CHAT_ID)) return;
    const text = typeof msg.text === "string" ? msg.text.trim().toLowerCase() : "";
    if (text.startsWith("/status") || text.startsWith("/cek")) {
      await this.sendTelegram(this.statusText(this.now(), await this.load()));
    } else if (text.startsWith("/start") || text.startsWith("/help")) {
      await this.sendTelegram(
        "Bot EA Monitor aktif.\n/status - kondisi semua EA & PC\n" +
        "Peringatan otomatis dikirim bila PC/MT5 mati, putus dari broker, atau AutoTrading mati."
      );
    }
  }

  // ----- alarm scheduling -----
  async reschedule(terminals: Record<string, TerminalState>) {
    let next = Infinity;
    for (const t of Object.values(terminals)) {
      if (t.status === "up") {
        for (const inst of Object.values(t.instances)) {
          if (inst.status === "up") {
            next = Math.min(next, inst.lastSeen + this.instanceStaleMs(inst));
          }
        }
      } else if (t.nextReminderAt !== null) {
        next = Math.min(next, t.nextReminderAt);
      }
    }
    const box = await this.loadOutbox();
    if (box.lines.length) next = Math.min(next, box.flushAt);

    if (next === Infinity) {
      await this.state.storage.deleteAlarm();
    } else {
      await this.state.storage.setAlarm(Math.max(next, this.now() + 1000));
    }
  }

  async ensureOutboxAlarm() {
    const box = await this.loadOutbox();
    if (!box.lines.length) return;
    const current = await this.state.storage.getAlarm();
    if (current === null || current > box.flushAt) {
      await this.state.storage.setAlarm(Math.max(box.flushAt, this.now() + 1000));
    }
  }
}

// ---------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------

export async function sendTelegramMessage(
  env: EaMonitorEnv,
  text: string
): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.warn("EA_MONITOR_TELEGRAM_NOT_CONFIGURED");
    return false;
  }
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: env.TELEGRAM_CHAT_ID,
          text: text.slice(0, 4000),
          parse_mode: "HTML",
          disable_web_page_preview: true
        })
      }
    );
    if (!res.ok) {
      console.error("EA_MONITOR_TELEGRAM_FAILURE", res.status, await res.text().catch(() => ""));
    }
    return res.ok;
  } catch (err) {
    console.error("EA_MONITOR_TELEGRAM_FAILURE", err instanceof Error ? err.message : String(err));
    return false;
  }
}
