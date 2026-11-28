/* Owner "Passkeys" panel: add or remove the devices that can finish a sign-in with a fingerprint or screen lock. */
import { api } from "../../shared/js/api.js";
import { confirmDialog, el, setBusy, toast } from "../../shared/js/ui.js";
import { passkeySupported, registerPasskey } from "../../shared/js/passkeys.js";

const when = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "never");
const deviceName = () => (navigator.userAgentData?.platform || navigator.platform || "This device").slice(0, 40);

export function passkeyPanel() {
  const list = el("div", { class: "stack" });
  const add = el("button", { class: "btn btn--primary", type: "button" }, "Add this device");
  const load = async () => {
    try {
      const { results } = await api.get("/auth/passkeys/");
      list.replaceChildren(...(results.length
        ? results.map((p) => el("div", { class: "row", style: "justify-content:space-between;align-items:center;gap:var(--s-3)" },
          el("span", {}, el("strong", {}, p.name), el("small", { class: "muted", style: "display:block" }, `Added ${when(p.created_at)}. Last used ${when(p.last_used_at)}.`)),
          el("button", { class: "btn btn--ghost btn--sm", type: "button", onclick: async () => {
            if (!(await confirmDialog({ title: `Remove ${p.name}?`, message: "This device will no longer be able to finish a sign-in. If it was your only passkey, you will sign in with your password alone.", confirmLabel: "Remove", danger: true }))) return;
            try { await api.delete(`/auth/passkeys/${p.id}/`); toast("Passkey removed.", { type: "success" }); load(); } catch (err) { toast(err.message, { type: "error" }); }
          } }, "Remove")))
        : [el("p", { class: "muted" }, "No devices yet. Your account is protected by your password alone.")]));
    } catch (err) { list.replaceChildren(el("p", { class: "muted" }, err.message)); }
  };
  add.addEventListener("click", async () => {
    setBusy(add, true);
    try { await registerPasskey({ api, name: deviceName() }); toast("This device is added. Next time you sign in it will ask for your fingerprint or screen lock.", { type: "success" }); await load(); }
    catch (err) { toast(err.message, { type: "error" }); } finally { setBusy(add, false); }
  });
  load();
  return el("div", { class: "stack" },
    el("p", { class: "muted" }, "Sign in with your fingerprint, face or screen lock after your password. Nothing to install and no codes to type. Add every phone or computer you use, so you are never locked out."),
    passkeySupported() ? null : el("p", { class: "muted" }, "This browser can't use passkeys. Open this page in Chrome, Edge or Safari to add one."),
    list, passkeySupported() ? add : null);
}
