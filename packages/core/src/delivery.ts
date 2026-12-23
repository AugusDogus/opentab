import { Context, Effect } from "effect";
import { Problem, type Send, type Unavailable, type Platform } from "./api";

export type Destination = {
  readonly id: string;
  readonly platform: typeof Platform.Type;
  readonly encrypted?: boolean;
  readonly pushToken: string | null;
};
export class DeliveryService extends Context.Service<
  DeliveryService,
  {
    readonly queueMobile?: boolean;
    readonly destinations: Effect.Effect<readonly Destination[], Unavailable>;
    readonly enqueue: (ids: readonly string[], tab: Send) => Effect.Effect<number, Unavailable>;
    readonly notify: (
      platform: "android" | "ios",
      token: string,
      tab: Send,
    ) => Effect.Effect<void, Unavailable>;
  }
>()("opentab/Delivery") {}

export const send = Effect.fn("send")(function* (source: string, tab: Send) {
  const service = yield* DeliveryService;
  const devices = yield* service.destinations;
  const targets = devices.filter(
    (d) => d.id !== source && (tab.target === undefined || tab.target === d.id),
  );
  if (!targets.length)
    return yield* new Problem({ message: "Choose another device signed in to your account." });
  let accepted = 0;
  let failure: Unavailable | undefined;
  const queues = (d: Destination) => service.queueMobile || d.platform === "browser" || d.encrypted;
  const queued = targets.filter(queues).map((d) => d.id);
  if (queued.length) {
    const result = yield* Effect.result(service.enqueue(queued, tab));
    if (result._tag === "Success") accepted = result.success;
    else failure = result.failure;
  }
  for (const target of targets) {
    if (queues(target) || target.platform === "browser" || !target.pushToken) continue;
    const result = yield* Effect.result(service.notify(target.platform, target.pushToken, tab));
    if (result._tag === "Success") accepted++;
    else failure = result.failure;
  }
  if (!accepted && failure) return yield* failure;
  if (!accepted)
    return yield* new Problem({
      message: "No device accepted the tab. Check notification permissions and try again.",
    });
  return { accepted, failed: targets.length - accepted };
});
