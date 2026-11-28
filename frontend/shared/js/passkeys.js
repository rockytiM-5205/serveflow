/* Passkeys: sign in with a fingerprint, face or screen lock. The browser does the hard part (navigator.credentials); this file only
 * converts between the server's JSON and what the browser wants, and turns the browser's failures into plain sentences. */
import { ApiError } from "./api.js";

const toBuffer = (text) => {
  const padded = (text + "=".repeat((4 - (text.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)).buffer;
};
const toText = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const passkeySupported = () => typeof window !== "undefined" && Boolean(window.PublicKeyCredential && navigator.credentials);

export function creationOptions(json) {
  return { publicKey: { ...json, challenge: toBuffer(json.challenge), user: { ...json.user, id: toBuffer(json.user.id) },
    excludeCredentials: (json.excludeCredentials ?? []).map((c) => ({ ...c, id: toBuffer(c.id) })) } };
}

export function requestOptions(json) {
  return { publicKey: { ...json, challenge: toBuffer(json.challenge), allowCredentials: (json.allowCredentials ?? []).map((c) => ({ ...c, id: toBuffer(c.id) })) } };
}

/** What the server's library expects back, from the browser's credential. */
export function credentialToJSON(credential) {
  const r = credential.response;
  const response = { clientDataJSON: toText(r.clientDataJSON) };
  if (r.attestationObject) { response.attestationObject = toText(r.attestationObject); response.transports = r.getTransports?.() ?? []; }
  if (r.authenticatorData) {
    response.authenticatorData = toText(r.authenticatorData);
    response.signature = toText(r.signature);
    if (r.userHandle) response.userHandle = toText(r.userHandle);
  }
  return { id: credential.id, rawId: toText(credential.rawId), type: credential.type, response,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {}, authenticatorAttachment: credential.authenticatorAttachment ?? undefined };
}

function friendly(err, action) {
  if (err instanceof ApiError) return err;
  const cancelled = err?.name === "NotAllowedError" || err?.name === "AbortError";
  return new ApiError({ status: 0, code: cancelled ? "passkey_cancelled" : "passkey_failed",
    message: cancelled ? `${action} was cancelled or timed out. Please try again.` : `${action} didn't work on this device. Please try again.` });
}

function requireSupport() {
  if (!passkeySupported()) {
    throw new ApiError({ status: 0, code: "passkey_unsupported", message: "This browser can't use a passkey. Open ServeFlow in Chrome, Edge or Safari and try again." });
  }
}

/** Asks the person for their fingerprint or screen lock to answer the sign-in challenge. Returns the JSON for the server. */
export async function getPasskey(options) {
  requireSupport();
  try { return credentialToJSON(await navigator.credentials.get(requestOptions(options))); } catch (err) { throw friendly(err, "Passkey sign-in"); }
}

/** Adds this device: asks the server for a challenge, asks the person to confirm, sends the result back. */
export async function registerPasskey({ api, name }) {
  requireSupport();
  const { options } = await api.post("/auth/passkeys/register/begin/", {});
  let credential;
  try { credential = credentialToJSON(await navigator.credentials.create(creationOptions(options))); } catch (err) { throw friendly(err, "Adding this device"); }
  return api.post("/auth/passkeys/register/finish/", { credential, name });
}
