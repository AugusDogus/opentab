import { Effect, Schema } from "effect";
import { expect, it } from "@effect/vitest";
import { DeliveryService, send } from "./delivery";
import { Unavailable, WebUrl } from "./api";

const url = "https://example.org/";
const destinations = Effect.succeed([
  { id: "here", platform: "browser", pushToken: null },
  { id: "phone", platform: "ios", pushToken: "apple-token" },
  { id: "tablet", platform: "android", pushToken: "android-token" },
  { id: "laptop", platform: "browser", pushToken: null },
  { id: "desktop", platform: "browser", pushToken: null },
  { id: "offline", platform: "android", pushToken: null },
] as const);

it.effect("counts only accepted deliveries and never sends back to the sender", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const batches: (readonly string[])[] = [];
    const report = yield* send("here", { url }).pipe(
      Effect.provideService(DeliveryService, {
        destinations,
        enqueue: (ids) =>
          Effect.sync(() => {
            batches.push(ids);
            return ids.length;
          }),
        notify: (platform, token) =>
          Effect.gen(function* () {
            calls.push(platform + ":" + token);
            if (platform === "ios") return yield* new Unavailable({ message: "Rejected by Apple" });
          }),
      }),
    );
    expect(report).toEqual({ accepted: 3, failed: 2 });
    expect(batches).toEqual([["laptop", "desktop"]]);
    expect(calls).toEqual(["ios:apple-token", "android:android-token"]);
  }),
);

it.effect("rejects a target with no notification token", () =>
  Effect.gen(function* () {
    const problem = yield* Effect.flip(
      send("here", { url, target: "offline" }).pipe(
        Effect.provideService(DeliveryService, {
          destinations,
          enqueue: () => Effect.die("unexpected enqueue"),
          notify: () => Effect.die("unexpected notification"),
        }),
      ),
    );
    expect(problem._tag).toBe("Problem");
  }),
);

it("accepts only web URLs without embedded credentials", () => {
  for (const value of [
    "file:///etc",
    "javascript:alert(1)",
    "https://user@example.org",
    "chrome://settings",
    "/relative",
  ]) {
    expect(Schema.is(WebUrl)(value)).toBe(false);
  }
  expect(Schema.is(WebUrl)(url)).toBe(true);
});

it.effect("reports a storage failure when the browser queue cannot accept a tab", () =>
  Effect.gen(function* () {
    const failure = new Unavailable({ message: "Queue offline" });
    const error = yield* Effect.flip(
      send("here", { url, target: "laptop" }).pipe(
        Effect.provideService(DeliveryService, {
          destinations,
          enqueue: () => Effect.fail(failure),
          notify: () => Effect.die("unexpected notification"),
        }),
      ),
    );
    expect(error).toBe(failure);
  }),
);
