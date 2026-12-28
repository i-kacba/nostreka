// SPDX-License-Identifier: MPL-2.0
// A link carries one secret in its fragment, which browsers never send to a
// server. Both ends derive the rest from it. Connect gets the ID and the token,
// from which it can derive neither the secret nor the channel keys.
import { decode, encode } from "./transport.mjs";

export async function linkKeys(seed) {
  if (!/^[\w-]{43}$/.test(seed)) throw new Error("Invalid link.");
  const material = await crypto.subtle.importKey("raw", decode(seed), "HKDF", false, ["deriveBits"]);
  const derive = async purpose => encode(new Uint8Array(await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("nostreka/link/1/" + purpose),
  }, material, 256)));
  const [id, token, secret] = await Promise.all(["id", "token", "secret"].map(derive));
  return { id, token, secret };
}

// The endpoints of a link have no names, so a guest learns none.
export const linkRoute = ({ id, token, secret }, side) =>
  ({ id, token, secret, side, host: "link", device: "guest", service: "share", mode: "control", web: true });
