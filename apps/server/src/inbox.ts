import { DurableObject } from "cloudflare:workers";
import { and, eq, gt, isNotNull, or, sql } from "drizzle-orm";
import type { Send } from "@opentab/core/api";
import { device, user } from "@opentab/db";
import { sendPreview } from "./relay";
import { database, reason, type Env } from "./env";

export type Result<A> = { ok: true; value: A } | { ok: false; reason: string };

// A throw inside blockConcurrencyWhile resets the object and drops every socket on the account.
async function attempt<A>(run: () => Promise<A>): Promise<Result<A>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, reason: reason(error) };
  }
}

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

  enqueue(owner: string, targets: readonly string[], tab: Send): Promise<Result<number>> {
    // Serialize membership checks with revocation so stale sends cannot recreate deleted queues.
    return this.ctx.blockConcurrencyWhile(async () => {
      const found = await attempt(async () =>
        database(this.env)
          .select({
            id: device.id,
            expires: device.expiresAt,
            registration: device.pushToken,
            publicKey: device.previewPublicKey,
            platform: device.platform,
          })
          .from(device)
          .where(
            and(
              eq(device.userId, owner),
              this.env.SELF_HOSTED === "true"
                ? undefined
                : or(
                    eq(device.platform, "browser"),
                    and(isNotNull(device.previewPublicKey), isNotNull(device.pushToken)),
                  ),
              gt(device.expiresAt, Date.now()),
              sql`${device.id} IN (SELECT value FROM json_each(${JSON.stringify(targets)}))`,
            ),
          ),
      );
      if (!found.ok) return found;
      const recipients = found.value;
      if (!recipients.length) return { ok: true, value: 0 };
      const storage = this.ctx.storage;
      const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
      const deliveries = recipients.map((recipient) => ({
        ...recipient,
        expires:
          recipient.platform === "browser" || this.env.SELF_HOSTED === "true"
            ? recipient.expires
            : Math.min(recipient.expires, expiresAt),
        tabId: crypto.randomUUID(),
      }));
      const next = Math.min(...deliveries.map((d) => d.expires));
      const alarm = await storage.getAlarm();
      if (alarm === null || next < alarm) await storage.setAlarm(next);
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
      for (const { registration, publicKey, tabId, platform } of deliveries) {
        if (!registration || platform === "browser") continue;
        this.ctx.waitUntil(
          sendPreview(this.env, platform, registration, publicKey, tabId, tab).catch(() => {
            console.warn("Encrypted notification failed. Tab remains queued.");
          }),
        );
      }
      this.wake(recipients.map((d) => d.id));
      return { ok: true, value: recipients.length };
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

  remove(owner: string, target: string): Promise<Result<boolean>> {
    return this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("DELETE FROM queue WHERE target = ?", target);
      const removed = await attempt(async () =>
        database(this.env)
          .delete(device)
          .where(and(eq(device.userId, owner), eq(device.id, target)))
          .returning({ id: device.id }),
      );
      if (!removed.ok) return removed;
      if (removed.value.length) this.disconnect(target);
      return { ok: true, value: removed.value.length > 0 };
    });
  }

  deleteAccount(owner: string): Promise<Result<true>> {
    return this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec("DELETE FROM queue");
      await this.ctx.storage.deleteAlarm();
      const deleted = await attempt(async () =>
        database(this.env).delete(user).where(eq(user.id, owner)),
      );
      if (!deleted.ok) return deleted;
      this.disconnect();
      return { ok: true, value: true };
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
