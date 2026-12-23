import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint as Endpoint, HttpApiGroup } from "effect/http-api";

export const WebUrl = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }),
);
export const Platform = Schema.Literals(["android", "ios", "browser"]);
export const Device = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  platform: Platform,
  available: Schema.Boolean,
});
export type Device = typeof Device.Type;
export const Profile = Schema.Struct({
  name: Schema.String,
  current: Schema.String,
  devices: Schema.Array(Device),
});
export type Profile = typeof Profile.Type;
export const Send = Schema.Struct({
  url: WebUrl,
  title: Schema.optional(Schema.String),
  target: Schema.optional(Schema.String),
});
export type Send = typeof Send.Type;
export const Delivery = Schema.Struct({ accepted: Schema.Int, failed: Schema.Int });
export const RelayRegistration = Schema.Struct({
  handle: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{100,2400}$/)),
  key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{43}=$/)),
});
export const Tab = Schema.Struct({
  id: Schema.String,
  url: WebUrl,
  title: Schema.NullOr(Schema.String),
});
export class Problem extends Schema.TaggedError<Problem>()(
  "Problem",
  {
    message: Schema.String,
  },
  { httpApiStatus: 400 },
) {}
export class Unavailable extends Schema.TaggedError<Unavailable>()(
  "Unavailable",
  {
    message: Schema.String,
  },
  { httpApiStatus: 503 },
) {}
export class SignedOut extends Schema.TaggedError<SignedOut>()(
  "SignedOut",
  {
    message: Schema.String,
  },
  { httpApiStatus: 401 },
) {}
const error = [Problem, Unavailable, SignedOut] as const;
const ok = Schema.Struct({ ok: Schema.Boolean });
const id = Schema.Struct({ id: Schema.NonEmptyString });
export const Api = HttpApi.make("OpenTab").add(
  HttpApiGroup.make("tabs").add(
    Endpoint.get("profile", "/v1/profile", { success: Profile, error }),
    Endpoint.post("push", "/v1/push", {
      payload: Schema.Struct({ token: Schema.NullOr(Schema.NonEmptyString) }),
      success: ok,
      error,
    }),
    Endpoint.post("alerts", "/v1/alerts", {
      payload: Schema.Union([
        Schema.Struct({ token: Schema.NonEmptyString, publicKey: Schema.String }),
        Schema.Struct({ handle: RelayRegistration.fields.handle, publicKey: Schema.String }),
      ]),
      success: ok,
      error,
    }),
    Endpoint.post("relay", "/v1/relay", {
      payload: Schema.Struct({ registration: Schema.NullOr(RelayRegistration) }),
      success: ok,
      error,
    }),
    Endpoint.post("received", "/v1/received", { payload: id, success: Schema.NullOr(Tab), error }),
    Endpoint.post("remove", "/v1/remove", { payload: id, success: ok, error }),
    Endpoint.post("deleteAccount", "/v1/delete-account", { success: ok, error }),
    Endpoint.post("send", "/v1/send", { payload: Send, success: Delivery, error }),
    Endpoint.get("pending", "/v1/pending", { success: Schema.Array(Tab), error }),
    Endpoint.post("ack", "/v1/ack", { payload: id, success: ok, error }),
  ),
);
