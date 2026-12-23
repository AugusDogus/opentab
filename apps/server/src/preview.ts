import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import type { Send } from "@opentab/core/api";

const encoder = new TextEncoder();
const decode = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

export function validPublicKey(value: string) {
  if (!/^[A-Za-z0-9+/]{1622}==$/.test(value)) return false;
  // Have the KEM validate the full recipient key before replacing a working registration.
  try {
    xwing.encapsulate(decode(value));
    return true;
  } catch {
    return false;
  }
}

async function encapsulate(publicKey: string) {
  const { cipherText, sharedSecret } = xwing.encapsulate(decode(publicKey));
  const root = await crypto.subtle.importKey("raw", new Uint8Array(sharedSecret), "HKDF", false, [
    "deriveKey",
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: encoder.encode("opentab-preview-xwing-v1"),
    },
    root,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  return { prefix: cipherText, key };
}

// A fresh X-Wing encapsulation precedes the nonce, padded ciphertext and GCM tag.
// Only existing private 1.1 registrations use the original symmetric format.
export async function sealPreview(
  recipient: { publicKey: string } | { key: string },
  id: string,
  tab: Send,
) {
  const { prefix, key } =
    "publicKey" in recipient
      ? await encapsulate(recipient.publicKey)
      : {
          prefix: new Uint8Array(),
          key: await crypto.subtle.importKey("raw", decode(recipient.key), "AES-GCM", false, [
            "encrypt",
          ]),
        };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const title = Array.from(tab.title?.trim() || new URL(tab.url).hostname)
    .slice(0, 150)
    .join("");
  const message = new Uint8Array(1024).fill(32);
  message.set(encoder.encode(JSON.stringify({ id, title })));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, message);
  return btoa(String.fromCharCode(...prefix, ...iv, ...new Uint8Array(encrypted)));
}
