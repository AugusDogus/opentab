import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { user } from "./auth";

const owner = () =>
  text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" });
const platform = () => text("platform", { enum: ["android", "ios", "browser"] }).notNull();

export const grant = sqliteTable("grant", {
  code: text("code").primaryKey(),
  userId: owner(),
  challenge: text("challenge").notNull(),
  platform: platform(),
  expiresAt: integer("expires_at").notNull(),
});

export const device = sqliteTable(
  "device",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    platform: platform(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    pushToken: text("push_token").unique(),
    previewPublicKey: text("preview_public_key"),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [index("device_owner").on(table.userId)],
);
