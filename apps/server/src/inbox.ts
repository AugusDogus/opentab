import { DurableObject } from "cloudflare:workers";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Send } from "@opentab/core/api";
import { device, user } from "@opentab/db";
import { sendPreview } from "./relay";
import { database, type Env } from "./env";

// One object per account. Socket tags survive hibernation and identify the receiving browser.
export class Inbox extends DurableObject<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS queue (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, target TEXT NOT NULL,
        url TEXT NOT NULL, title TEXT, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recipient ON queue(target, seq);
      CREATE INDEX IF NOT EXISTS expiry ON queue(expires);
    `);
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  fetch(request: Request) {
    const device = request.headers.get("X-Device-Id");
    if (!device || request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a browser connection", { status: 400 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [device]);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: { "Sec-WebSocket-Protocol": "opentab" },
    });
  }

  enqueue(owner: string, targets: readonly string[], tab: Send) {
    // Serialize membership checks with revocation so stale sends cannot recreate deleted queues.
    return this.ctx.blockConcurrencyWhile(async () => {
      const recipients = await database(this.env)
        .select({
          id: device.id,
          expires: device.expiresAt,
          registration: device.pushToken,
          platform: device.platform,
        })
        .from(device)
        .where(
          and(
            eq(device.userId, owner),
            this.env.SELF_HOSTED === "true" ? undefined : eq(device.platform, "browser"),
            gt(device.expiresAt, Date.now()),
            sql`${device.id} IN (SELECT value FROM json_each(${JSON.stringify(targets)}))`,
          ),
        );
      if (!recipients.length) return 0;
      const storage = this.ctx.storage;
      const next = Math.min(...recipients.map((d) => d.expires));
      const alarm = await storage.getAlarm();
      if (alarm === null || next < alarm) await storage.setAlarm(next);
      const deliveries = recipients.map((recipient) => ({
        ...recipient,
        tabId: crypto.randomUUID(),
      }));
      storage.transactionSync(() => {
        for (const { id, expires, tabId } of deliveries) {
          storage.sql.exec(
            "INSERT INTO queue(id,target,url,title,expires) VALUES (?,?,?,?,?)",
            tabId,
            id,
            tab.url,
            tab.title ?? null,
            expires,
          );
        }
      });
      if (this.env.SELF_HOSTED === "true") {
        for (const { registration, tabId, platform } of deliveries) {
          if (!registration || platform === "browser") continue;
          this.ctx.waitUntil(
            sendPreview(registration, tabId, tab).catch(() => {
              console.warn("Encrypted notification failed. Tab remains queued.");
            }),
          );
        }
      }
      this.wake(recipients.map((d) => d.id));
      return recipients.length;
    });
  }

  pending(target: string) {
    return this.ctx.storage.sql
      .exec<{ id: string; url: string; title: string | null }>(
        "SELECT id,url,title FROM queue WHERE target = ? AND expires > ? ORDER BY seq LIMIT 50",
        target,
        Date.now(),
      )
      .toArray();
  }

  received(target: string, id: string) {
    return (
      this.ctx.storage.sql
        .exec<{ id: string; url: string; title: string | null }>(
          "SELECT id,url,title FROM queue WHERE target = ? AND id = ? AND expires > ?",
          target,
          id,
          Date.now(),
        )
        .toArray()[0] ?? null
    );
  }

  ack(target: string, id: string) {
    this.ctx.storage.sql.exec("DELETE FROM queue WHERE target = ? AND id = ?", target, id);
  }

  async alarm() {
    const storage = this.ctx.storage;
    storage.sql.exec("DELETE FROM queue WHERE expires <= ?", Date.now());
    const { next } = storage.sql
      .exec<{ next: number | null }>("SELECT MIN(expires) AS next FROM queue")
      .one();
    if (next !== null) await storage.setAlarm(next);
  }

  remove(owner: string, target: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("DELETE FROM queue WHERE target = ?", target);
      const [removed] = await database(this.env)
        .delete(device)
        .where(and(eq(device.userId, owner), eq(device.id, target)))
        .returning({ id: device.id });
      if (removed) this.disconnect(target);
      return !!removed;
    });
  }

  deleteAccount(owner: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("DELETE FROM queue");
      await this.ctx.storage.deleteAlarm();
      await database(this.env).delete(user).where(eq(user.id, owner));
      this.disconnect();
    });
  }

  private wake(devices: string[]) {
    for (const device of devices) {
      for (const socket of this.ctx.getWebSockets(device)) {
        try {
          socket.send("pending");
        } catch {
          // A closing socket must not interrupt delivery to the remaining devices.
          console.warn("Browser disconnected during delivery. Tab remains queued.");
        }
      }
    }
  }

  private disconnect(device?: string) {
    for (const socket of this.ctx.getWebSockets(device)) {
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, "Signed out");
    }
  }

  webSocketMessage(socket: WebSocket) {
    socket.close(1000);
  }

  webSocketClose(socket: WebSocket, code: number, reason: string) {
    if (socket.readyState < WebSocket.CLOSING) socket.close(code, reason);
  }
}
