import { and, eq, gt, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { HttpRouter, HttpServer } from "effect/http";
import { Api, Problem, SignedOut, Unavailable } from "@opentab/core/api";
import { DeliveryService, send } from "@opentab/core/delivery";
import { account, device, user } from "@opentab/db";
import {
  authorize,
  digest,
  isReviewAccount,
  pairingMode,
  privateOwner,
  reviewEnabled,
  revokeApple,
} from "./auth";
import { database, reason, type Env } from "./env";
import type { Result } from "./inbox";
import { relay, validAddress } from "./relay";
import { validPublicKey } from "./preview";
import { appleConfigured, notify } from "./push";

export { Inbox } from "./inbox";

const failed = () => new Unavailable({ message: "OpenTab is unavailable. Please try again." });
const unavailable = (cause: string) => {
  console.error("OpenTab query failed", cause);
  return failed();
};
const query = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => unavailable(reason(error)) });
const inboxQuery = <A>(run: () => Promise<Result<A>>) =>
  Effect.flatMap(query(run), (result) =>
    result.ok ? Effect.succeed(result.value) : Effect.fail(unavailable(result.reason)),
  );

async function authenticated(request: Request, env: Env) {
  const db = database(env);
  const socket =
    new URL(request.url).pathname === "/v1/live" && request.headers.get("upgrade") === "websocket";
  const token = socket
    ? request.headers.get("sec-websocket-protocol")?.match(/^opentab,\s*([a-f0-9-]+)$/)?.[1]
    : request.headers.get("authorization")?.match(/^Bearer ([a-f0-9-]+)$/)?.[1];
  const encrypted = sql<boolean>`${device.previewPublicKey} is not null`.mapWith(Boolean);
  const [current] = token
    ? await db
        .select({
          id: device.id,
          owner: device.userId,
          name: user.name,
          platform: device.platform,
          encrypted,
        })
        .from(device)
        .innerJoin(user, eq(user.id, device.userId))
        .where(
          and(
            eq(device.tokenHash, await digest(token)),
            gt(device.expiresAt, Date.now()),
            pairingMode(env)
              ? eq(user.id, privateOwner)
              : env.SELF_HOSTED === "true"
                ? and(
                    eq(user.emailVerified, true),
                    sql`lower(${user.email}) = ${env.OWNER_EMAIL?.trim().toLowerCase() ?? ""}`,
                  )
                : undefined,
          ),
        )
    : [];
  if (!current || (isReviewAccount(current.owner) && !reviewEnabled(env, current.owner)))
    return Response.json(new SignedOut({ message: "Sign in to OpenTab again." }), { status: 401 });
  const inbox = () => env.INBOX.getByName(current.owner);
  if (socket && current.platform === "browser")
    return inbox().fetch("https://inbox/", {
      headers: { Upgrade: "websocket", "X-Device-Id": current.id },
    });
  const devices = query(() =>
    db
      .select({
        id: device.id,
        name: device.name,
        platform: device.platform,
        pushToken: device.pushToken,
        encrypted,
      })
      .from(device)
      .where(and(eq(device.userId, current.owner), gt(device.expiresAt, Date.now()))),
  );
  const service = Layer.succeed(DeliveryService, {
    destinations: devices,
    queueMobile: env.SELF_HOSTED === "true",
    notify: notify(env),
    enqueue: (targets, tab) => inboxQuery(() => inbox().enqueue(current.owner, targets, tab)),
  });
  const ok = { ok: true };
  const savePush = (pushToken: string | null, previewPublicKey: string | null) =>
    query(async () => {
      const update = db
        .update(device)
        .set({ pushToken, previewPublicKey })
        .where(eq(device.id, current.id));
      if (pushToken) {
        await db.batch([
          db
            .update(device)
            .set({ pushToken: null, previewPublicKey: null })
            .where(eq(device.pushToken, pushToken)),
          update,
        ]);
      } else await update;
      return ok;
    });
  const handlers = HttpApiBuilder.group(Api, "tabs", (h) =>
    h
      .handle("profile", () =>
        Effect.map(devices, (rows) => ({
          name: current.name,
          current: current.id,
          devices: rows.map(({ pushToken, id, name, platform }) => ({
            id,
            name,
            platform,
            available:
              env.SELF_HOSTED === "true" ||
              platform === "browser" ||
              (!!pushToken && (platform !== "ios" || appleConfigured(env))),
          })),
        })),
      )
      .handle("alerts", ({ payload }) => {
        const direct = "token" in payload;
        const hosted = env.SELF_HOSTED !== "true";
        if (
          current.platform === "browser" ||
          direct !== hosted ||
          (direct && !validAddress({ platform: current.platform, token: payload.token })) ||
          !validPublicKey(payload.publicKey)
        )
          return Effect.fail(
            new Problem({ message: "Invalid encrypted notification registration." }),
          );
        return savePush(direct ? payload.token : payload.handle, payload.publicKey);
      })
      .handle("push", ({ payload }) => {
        if (
          env.SELF_HOSTED === "true" ||
          current.platform === "browser" ||
          (current.encrypted && payload.token) ||
          (current.platform === "ios" && payload.token && !/^[a-f0-9]+$/.test(payload.token))
        )
          return Effect.fail(new Problem({ message: "Invalid notification token." }));
        return savePush(payload.token, null);
      })
      .handle("relay", ({ payload }) => {
        if (
          env.SELF_HOSTED !== "true" ||
          current.platform === "browser" ||
          (current.encrypted && payload.registration)
        )
          return Effect.fail(
            new Problem({ message: "Only private mobile devices can enable the relay." }),
          );
        return savePush(payload.registration ? JSON.stringify(payload.registration) : null, null);
      })
      .handle("received", ({ payload }) => query(() => inbox().received(current.id, payload.id)))
      .handle("remove", ({ payload }) =>
        inboxQuery(() => inbox().remove(current.owner, payload.id)).pipe(
          Effect.flatMap((removed) =>
            removed
              ? Effect.succeed(ok)
              : Effect.fail(new Problem({ message: "Device not found. Refresh the list." })),
          ),
        ),
      )
      .handle("deleteAccount", () =>
        inboxQuery(async () => {
          const linked = await db
            .select({ refreshToken: account.refreshToken })
            .from(account)
            .where(and(eq(account.userId, current.owner), eq(account.providerId, "apple")));
          const deleted = await inbox().deleteAccount(current.owner);
          if (deleted.ok)
            for (const { refreshToken } of linked)
              if (refreshToken) await revokeApple(env, refreshToken);
          return deleted;
        }).pipe(Effect.as(ok)),
      )
      .handle("send", ({ payload }) => send(current.id, payload).pipe(Effect.provide(service)))
      .handle("pending", () => query(() => inbox().pending(current.id)))
      .handle("ack", ({ payload }) =>
        query(async () => {
          await inbox().ack(current.id, payload.id);
          return ok;
        }),
      ),
  );
  const app = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(Api).pipe(
      Layer.provide(handlers),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );
  try {
    return await app.handler(request);
  } finally {
    await app.dispose();
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    try {
      if (env.SELF_HOSTED === "true" && path === "/login/") {
        if (pairingMode(env)) {
          const target = new URL(request.url);
          target.pathname = "/pair/";
          return Response.redirect(target.toString(), 302);
        }
        if (env.ASSETS) return env.ASSETS.fetch(request);
      }
      if (env.SELF_HOSTED === "true" && path === "/") {
        return new Response(
          "Private OpenTab server\n\nOn each device, choose Use your own server on the sign-in screen and enter " +
            new URL(request.url).origin +
            (pairingMode(env)
              ? ". Enter your private setup code to pair."
              : ". Then continue with GitHub."),
          {
            headers: { "Content-Type": "text/plain; charset=utf-8", "X-Robots-Tag": "noindex" },
          },
        );
      }
      if (path === "/health") return Response.json({ ok: true });
      if (path.startsWith("/api/relay/")) return await relay(request, env, path);
      if (path.startsWith("/api/")) {
        if (env.SELF_HOSTED !== "true") return await authorize(request, env);
        if (
          pairingMode(env)
            ? !/^[a-f0-9]{32}$/.test(env.SETUP_CODE ?? "")
            : !env.OWNER_EMAIL?.trim() ||
              !env.GITHUB_CLIENT_ID ||
              !env.GITHUB_CLIENT_SECRET ||
              !env.BETTER_AUTH_SECRET ||
              env.BETTER_AUTH_SECRET.length < 32
        ) {
          return Response.json(
            { message: "Finish configuring the OpenTab Worker secrets." },
            { status: 503 },
          );
        }
        return await authorize(request, { ...env, BETTER_AUTH_URL: new URL(request.url).origin });
      }
      if (path.startsWith("/v1/")) return await authenticated(request, env);
      return new Response("Page not found", { status: 404 });
    } catch (error) {
      console.error("OpenTab request failed", request.method, path, reason(error));
      return Response.json(failed(), { status: 503 });
    }
  },
};
