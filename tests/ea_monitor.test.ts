import test from "node:test";
import assert from "node:assert/strict";
import {
  EaMonitor,
  formatDuration,
  parseEvent,
  parseHeartbeat
} from "../src/ea_monitor.ts";

function fakeState() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    data,
    get alarm() { return alarm; },
    storage: {
      async get<T>(key: string) {
        const v = data.get(key);
        return v === undefined ? undefined : structuredClone(v) as T;
      },
      async put(key: string, value: unknown) { data.set(key, structuredClone(value)); },
      async getAlarm() { return alarm; },
      async setAlarm(t: number) { alarm = t; },
      async deleteAlarm() { alarm = null; }
    }
  };
}

function setup(env: Record<string, string> = {}) {
  const state = fakeState();
  const mon = new EaMonitor(state, { TELEGRAM_CHAT_ID: "42", ...env });
  let clock = Date.UTC(2026, 11, 15, 0, 0, 0);
  mon.now = () => clock;
  const sent: string[] = [];
  mon.sendTelegram = async (text) => { sent.push(text); return true; };
  return {
    state,
    mon,
    sent,
    advance(sec: number) { clock += sec * 1000; },
    get clock() { return clock; }
  };
}

const hb = (over: Record<string, unknown> = {}) => parseHeartbeat({
  terminal: "MiniPC",
  instance: "EURUSD-3657701",
  symbol: "EURUSD",
  magic: 3657701,
  interval_sec: 60,
  balance: 10000,
  equity: 9950,
  currency: "USC",
  positions: 2,
  floating: -50,
  broker_connected: true,
  trade_allowed: true,
  ...over
})!;

test("validation rejects missing ids and bad kinds", () => {
  assert.equal(parseHeartbeat({ terminal: "x" }), null);
  assert.equal(parseHeartbeat({ terminal: "", instance: "a" }), null);
  assert.equal(parseEvent({ terminal: "x", instance: "y", kind: "rm -rf" }), null);
  assert.ok(parseEvent({ terminal: "x", instance: "y", kind: "trade_close", text: "ok" }));
});

test("formatDuration is human readable", () => {
  assert.equal(formatDuration(30_000), "<1 menit");
  assert.equal(formatDuration(5 * 60_000), "5 menit");
  assert.equal(formatDuration(90 * 60_000), "1 jam 30 menit");
});

test("heartbeat arms an alarm at the stale deadline", async () => {
  const s = setup();
  await s.mon.heartbeat(hb());
  assert.equal(s.state.alarm, s.clock + 15_000); // outbox flush first
  await s.mon.alarm(); // not yet stale; nothing happens except outbox not due
  s.advance(15);
  await s.mon.alarm();
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /mulai dipantau/);
  assert.equal(s.state.alarm, s.clock - 15_000 + 180_000);
});

test("silence triggers DOWN, reminders, then recovery", async () => {
  const s = setup();
  await s.mon.heartbeat(hb());
  s.advance(15);
  await s.mon.alarm();
  s.sent.length = 0;

  s.advance(170); // 185 s after the last heartbeat
  await s.mon.alarm();
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /PC \/ MT5 MATI: MiniPC/);
  assert.match(s.sent[0], /Posisi EA terbuka: 2/);

  // reminders every 30 min, at most 3
  for (let i = 1; i <= 4; i++) {
    s.advance(30 * 60);
    await s.mon.alarm();
  }
  const reminders = s.sent.filter((m) => /MASIH MATI/.test(m));
  assert.equal(reminders.length, 3);
  assert.equal(s.state.alarm, null);

  s.sent.length = 0;
  await s.mon.heartbeat(hb());
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /PULIH: MiniPC online lagi/);
  assert.match(s.sent[0], /Mati sekitar 2 jam 3 menit/);
});

test("one silent chart while another is alive is reported per chart", async () => {
  const s = setup();
  await s.mon.heartbeat(hb());
  await s.mon.heartbeat(hb({ instance: "GBPUSD-3657702", symbol: "GBPUSD", magic: 3657702 }));
  s.advance(15);
  await s.mon.alarm();
  s.sent.length = 0;

  for (let i = 0; i < 4; i++) {
    s.advance(60);
    await s.mon.heartbeat(hb({ instance: "GBPUSD-3657702", symbol: "GBPUSD", magic: 3657702 }));
    await s.mon.alarm();
  }
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /EA berhenti mengirim heartbeat/);
  assert.match(s.sent[0], /EURUSD #3657701/);
});

test("broker disconnect and AutoTrading off alert once and recover", async () => {
  const s = setup();
  await s.mon.heartbeat(hb());
  await s.mon.heartbeat(hb({ broker_connected: false, disconnected_sec: 30 }));
  assert.equal(s.sent.length, 0);
  await s.mon.heartbeat(hb({ broker_connected: false, disconnected_sec: 150 }));
  await s.mon.heartbeat(hb({ broker_connected: false, disconnected_sec: 210 }));
  assert.equal(s.sent.filter((m) => /putus dari server broker/.test(m)).length, 1);
  await s.mon.heartbeat(hb());
  assert.ok(s.sent.some((m) => /koneksi ke server broker pulih/.test(m)));

  await s.mon.heartbeat(hb({ trade_allowed: false }));
  await s.mon.heartbeat(hb({ trade_allowed: false }));
  assert.equal(s.sent.filter((m) => /AutoTrading MATI/.test(m)).length, 1);
  await s.mon.heartbeat(hb());
  assert.ok(s.sent.some((m) => /AutoTrading aktif lagi/.test(m)));
});

test("removing the EA stops monitoring without a DOWN alert", async () => {
  const s = setup();
  await s.mon.heartbeat(hb());
  await s.mon.event(parseEvent({
    terminal: "MiniPC", instance: "EURUSD-3657701", kind: "stop", reason: 1
  })!);
  s.advance(600);
  await s.mon.alarm();
  assert.ok(!s.sent.some((m) => /MATI/.test(m)));
  assert.equal(s.state.alarm, null);
});

test("recompile is silent, MT5 close is reported, trade events are forwarded", async () => {
  const s = setup();
  await s.mon.heartbeat(hb());
  s.advance(15);
  await s.mon.alarm();
  s.sent.length = 0;
  await s.mon.event(parseEvent({ terminal: "MiniPC", instance: "EURUSD-3657701", kind: "stop", reason: 2 })!);
  assert.equal(s.sent.length, 0);
  await s.mon.event(parseEvent({ terminal: "MiniPC", instance: "EURUSD-3657701", kind: "stop", reason: 9 })!);
  assert.match(s.sent[0], /MT5 ditutup/);
  await s.mon.event(parseEvent({
    terminal: "MiniPC", instance: "EURUSD-3657701", symbol: "EURUSD", magic: 3657701,
    kind: "trade_close", text: "Basket BUY ditutup <TP> +12.50"
  })!);
  assert.match(s.sent[1], /Basket BUY ditutup &lt;TP&gt; \+12\.50/);
});

test("telegram /status only answers the configured chat", async () => {
  const s = setup();
  await s.mon.heartbeat(hb());
  s.sent.length = 0;
  await s.mon.telegramUpdate({ message: { chat: { id: 7 }, text: "/status" } });
  assert.equal(s.sent.length, 0);
  await s.mon.telegramUpdate({ message: { chat: { id: 42 }, text: "/status" } });
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0], /MiniPC.*ONLINE/);
  assert.match(s.sent[0], /EURUSD #3657701/);
});
