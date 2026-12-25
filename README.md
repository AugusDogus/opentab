# OpenTab

Send a web page to another device. In Helium, use the toolbar popup or the page context menu to send to one device or all of them. On Android and iOS, choose OpenTab in the system share sheet. Tap a notification to open the link on a phone.

## Run your own server

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AugusDogus/opentab)

Keep devices and tabs in your own Cloudflare account. The button provisions a Worker, D1 database and SQLite Durable Objects. Pairing works without an OpenTab account, OAuth app or push credentials.

1. Generate a private setup code with `openssl rand -hex 16` and save it in a password manager.
2. Click **Deploy to Cloudflare**, choose a Worker name and paste the code into the `SETUP_CODE` secret. Keep the repository root, `pnpm build` and `pnpm run deploy`. The deploy script applies D1 migrations before publishing.
3. Copy the Worker address, for example `https://opentab.example.workers.dev`. Sign out on each device, choose **Use your own server** and enter that address.
4. Choose **Connect device**, check the server address in the browser and enter the same setup code on each device. To switch back, sign out and choose **Use default server**.

Anyone with the code can pair a device and manage the entire account. Never commit the code or put it in a URL. If it leaks, replace the Worker secret and sign out unrecognized devices. Changing the code preserves paired devices. Your server can read titles and URLs and open links in connected browsers, so use one you trust.

If your store version lacks the server picker, build the [extension](#browser-extension), [Android app](#android) or [iOS app](#ios) from this checkout. Keep the default build settings and enter your Worker address in the app. Changing servers starts a separate session and does not transfer devices or tabs.

### Optional encrypted alerts

Browsers receive tabs live. Phones keep a **Received tabs** inbox on your Worker. Open or refresh the app to see it. Open or dismiss a tab to remove it. With alerts off, the private server does not contact OpenTab for delivery.

Choose **Enable encrypted alerts** on a phone to use OpenTab’s relay. The official mobile builds use OpenTab’s APNs and Firebase credentials. The phone shares its push token with the relay and sends an opaque routing handle and its X-Wing public key to your Worker. The Worker encrypts the title (or hostname) and tab ID with AES-256-GCM. The relay and push provider see the encrypted preview and routing metadata, including timing. The full URL stays on your server until the phone retrieves it. Titles can appear on the lock screen according to device settings.

Tapping an alert retrieves the tab directly from your Worker. A failed push leaves it queued. Routing handles expire after 30 days and renew when you open the app after a week. Choose **Turn off encrypted alerts** to remove the registration from your server and the preview key from your phone. Already issued handles expire automatically.

Existing self-hosters should update the Worker and apply its D1 migrations with `pnpm run deploy` before upgrading the apps. The new apps register a public key on the next launch if alerts were enabled. An outdated Worker can still serve the inbox.

### Optional GitHub sign-in

Existing private GitHub deployments keep working. To use GitHub instead of a setup code, omit `SETUP_CODE`, [register a GitHub OAuth app](https://github.com/settings/applications/new) and append `/api/auth/callback/github` to your Worker origin for the callback. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, your verified GitHub email as `OWNER_EMAIL`, and a new `BETTER_AUTH_SECRET` from `openssl rand -hex 32` as Worker secrets. For `OWNER_EMAIL`, use the public email on your GitHub profile, or your primary email if none is public. The two sign-in methods use separate accounts.

## Notification privacy

The mobile apps in this checkout enable encrypted previews automatically on the hosted service when you allow notifications. On a private Worker, alerts remain opt-in. Open the updated app once to register. Older hosted clients still receive titles and URLs through their push provider. Version 1.1 private clients use their existing shared AES key until upgraded.

The phone keeps its private key in the iOS Keychain or encrypted under Android Keystore. For each alert the sending Worker uses X-Wing (ML-KEM-768 and X25519) and HKDF-SHA-256 to derive a fresh AES-256-GCM key. It sends only a padded, encrypted title and tab ID with the encapsulation, nonce and authentication tag. The phone decrypts the preview locally and fetches the URL over an authenticated connection. This protects notification content from push providers. The server handling your tabs can read their contents.

On the hosted service, received tabs for updated phones expire after 24 hours at most. Open or dismiss a tab in the app to remove it sooner. If an alert fails, check **Received tabs**.

## Architecture

OpenTab follows [Rat Stack](https://ratstack.sh/) with a pnpm and Turborepo workspace.

- `packages/core` defines the Effect 4 HTTP API, schemas, typed failures and delivery service. Both native clients use the same JSON endpoints as the generated Effect client.
- `apps/server` contains the Vite site and the Cloudflare Worker API. Better Auth runs sign-in in the system browser. A two-minute, single-use code binds each device to a locally generated verifier. The API stores a hash of the device credential. Sign-out removes that device and account deletion cascades to all devices.
- `packages/db` contains the Drizzle schema and D1 migrations. Each user’s Inbox Durable Object stores pending browser and mobile deliveries in SQLite and manages live connections. A send queues one copy per recipient in a transaction, then signals the matching browser sockets. Each browser reads its own queue in arrival order, up to 50 tabs at a time. Acknowledging a tab removes it. Revoking or expiring a device clears its queue. A queued tab counts as accepted even if its alert fails. Older hosted mobile clients require a successful APNs or FCM response.
- `apps/extension` uses Effect UI, XState with @xstate/effect, and a Manifest V3 module service worker for Helium and Chromium 116 or later.
- `apps/android` is a Kotlin and Jetpack Compose Material 3 app for Android 8 and later.
- `apps/ios` contains the SwiftUI app, share extension and notification service extension for iOS 26 and later. They share a Keychain access group.
- `apps/infra` declares the Worker, static assets, secrets, D1 migrations and Durable Object binding with Alchemy.

This is a new database and protocol. Old Turso data, Expo tokens, extension sessions and queued tabs are not imported. Install the new clients and sign in again on each device. The previous service used a different database and protocol.

## Run locally

Use Node 24.18 or later and pnpm 11.29.0.

```sh
pnpm install --frozen-lockfile
cp apps/server/.env.example apps/server/.dev.vars
pnpm --filter @opentab/server migrate
pnpm dev
```

Set a random Better Auth secret and the OAuth credentials in the ignored variables file. Set BETTER_AUTH_URL to the exact public origin without a trailing slash. Register /api/auth/callback/github, /api/auth/callback/google and /api/auth/callback/apple on that origin with the providers. Use an HTTPS development origin for Apple and the native apps.

The local Worker listens on port 3000. Load apps/extension/build/chrome-mv3-dev as an unpacked extension in Helium. Set OPENTAB_SERVER_URL before building to point the extension at another origin. Production builds default to https://opentab.sh. The Worker serves the built website, so rerun the server build after website edits.

### Browser extension

Load `apps/extension/build/chrome-mv3-prod` after running `pnpm --filter @opentab/extension build`. The popup and page context menu send to one device or all other devices.

D1 stores Better Auth identities, sessions, one-time grants, and the device registry. The Worker looks up a hashed device token to find its owner before routing to that user’s Inbox. D1 also enforces push token uniqueness across accounts. Revoking a browser disconnects its tagged sockets, and deleting the account disconnects all its browsers.

The service worker connects at startup and after sign-in. A 20-second WebSocket heartbeat keeps the connection active. The Inbox Durable Object answers automatically, including during hibernation. Deploy the matching Worker before distributing this extension. Older servers close the socket on the first heartbeat.

A disconnect triggers a retry after five seconds. A one-minute alarm can restart a stopped worker while signed in. Chromium can delay alarms, especially during sleep. On reconnect the extension checks for queued tabs and acknowledges each after opening it.

### Android

Use Android Studio, JDK 17 and Android SDK 36. The inbox works without Firebase. Notifications through OpenTab require the matching Firebase configuration for sh.opentab at apps/android/app/google-services.json.

```sh
cd apps/android
./gradlew testDebugUnitTest lintDebug assembleDebug
```

### iOS

Open apps/ios/OpenTab.xcodeproj with Xcode 27 or later. Build App Store and TestFlight archives with the iOS 27 SDK or later. Keep the deployment target at iOS 26.0 for the app, share extension and notification service extension.

Select a team for all three targets. Enable Push Notifications on sh.opentab and share the Keychain group sh.opentab.shared (with your app identifier prefix) across sh.opentab, sh.opentab.share-extension and sh.opentab.notification. Using the official push relay requires an app signed for the official APNs topic and environment.

The following Apple service credentials are only needed if you operate a server with Apple sign-in or push notifications.

For Sign in with Apple, set APPLE_CLIENT_ID to the web Services ID and configure APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY. The Worker signs one-day client secrets automatically. A manually generated APPLE_CLIENT_SECRET is supported when the signing key is absent.

Configure the APNs signing key, key ID and team ID on the Worker. Set APNS_ENVIRONMENT to development for sandbox builds or production for distribution builds. Supply private keys in PKCS#8 PEM format with real newlines or escaped newline sequences.

## Production

The `opentab-api` Cloudflare Worker serves the Vite build from Workers Static Assets. Requests to `/api/*`, `/v1/*` and `/health` go directly to Worker code. Keep `https://opentab.sh` as the origin for sign-in, OAuth callbacks and cookies. The extension also uses `https://opentab-api.augusdogus.workers.dev` for delivery and WebSockets.

Cloudflare hosts DNS for `opentab.sh`. Keep the apex and `www` records proxied. The apex Worker route handles all paths and a Cloudflare Page Rule redirects `www` to the apex. Both records use the reserved address `192.0.2.1` because there is no origin server. Vercel remains the domain registrar.

Apply pending D1 migrations to the hosted database before pushing schema-dependent changes. Every push to `main` runs [the deployment workflow](.github/workflows/deploy.yml). It runs `pnpm check`, publishes the Worker and website together, then verifies the production health endpoint and homepage. The GitHub environment `cloudflare-production` is restricted to `main` and supplies `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. The token needs Workers Scripts Write for the hosting account. Application secrets stay on Cloudflare.

The workflow uses Wrangler versions and [the production configuration](apps/server/wrangler.production.jsonc). Manage routes, DNS, and database migrations separately. The original `opentab` Worker and Alchemy stack are separate resources. To check a build locally, run

```sh
pnpm check
pnpm --filter @opentab/server exec wrangler deploy --config wrangler.production.jsonc --dry-run
```

For authentication changes, verify all three sign-in redirects and browser delivery. To roll back, redeploy the last working version of `opentab-api` that includes both the Worker and its assets. Revert the offending change on `main` before the next deployment.

## Staging

Use `https://opentab-staging.augusdogus.workers.dev` as the proposed staging origin. The Alchemy staging stack names its Worker `opentab-staging` and provisions separate D1 and Inbox storage. Keep its resources separate from production.

1. Set BETTER_AUTH_URL to the staging origin. Generate a separate BETTER_AUTH_SECRET. Configure the three callback URLs above in the staging OAuth clients.
2. Supply the FCM service account and APNs signing key listed in [the Worker configuration](apps/server/.env.example). Use the production APNs endpoint for ad hoc iOS builds. Expo-managed push credentials alone cannot authenticate the Worker.
3. Build the site with `pnpm --filter @opentab/server build`, then run `pnpm --filter @opentab/infra plan --stage staging`. Verify the account, origin and isolated resources before running `pnpm --filter @opentab/infra deploy --stage staging`.
4. Check `/health` and each OAuth callback. Point all three clients at the same origin. Send tabs in both directions, restart the browser with tabs queued, and confirm sign-out revokes access.

## Verify and release

```sh
pnpm check
pnpm build
```

Tests run locally with a simulated OAuth provider, Miniflare, temporary D1 storage and a mocked extension API. The server build uses Wrangler dry-run. Neither command deploys resources.

To preview a separate Alchemy stack, build the site, configure a Cloudflare profile in Alchemy, provide the variables from apps/server/.env.example in the process environment, then run `pnpm --filter @opentab/infra plan`. Alchemy manages the remote schema. Serve the Worker at the same origin as BETTER_AUTH_URL.

The tag workflow builds the extension, a signed Android APK and an ad hoc iOS IPA. Set OPENTAB_SERVER_URL in GitHub repository variables. Configure the signing secrets listed in .github/workflows/release.yml, including all three iOS provisioning profiles and the original Android signing key for upgrades. Use `IOS_NOTIFICATION_PROFILE_BASE64` for sh.opentab.notification. CI takes the release version from apps/extension/package.json. Manual workflow runs build artifacts only. Provide EXTENSION_PRIVATE_KEY_BASE64 to keep the same extension ID across signed CRX updates. Without it, the workflow packages the ZIP only.

Before cutover, confirm the production origin, OAuth redirects and push environments, then repeat the staging checks with release builds. Keep the old deployment and its data available for rollback. Switch traffic only after verification and approval.
