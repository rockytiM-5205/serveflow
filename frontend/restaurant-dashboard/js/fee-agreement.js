/* Billing > Fee agreement: what share of pickup and late-pickup fees ServeFlow keeps, what is owed this week, the weekly statements and
 * how to pay them. The server works out every amount; this card only shows it and records the owner's "Accept". */
import { ApiError, api } from "../../shared/js/api.js";
import { el, formatMoney, setBusy, toast } from "../../shared/js/ui.js";

const money = (v) => formatMoney(Number(v), "NGN");
const day = (v) => (v ? new Date(v).toLocaleDateString(undefined, { dateStyle: "medium" }) : "—");
const pct = (v) => `${Number(v)}%`;

export function feeAgreementCard(slug) {
  const base = `/restaurants/${encodeURIComponent(slug)}/revenue-share/`;
  const box = el("section", { class: "card card__pad stack", id: "fee-agreement" }, el("h2", {}, "Fee agreement"), el("p", { class: "muted" }, "Loading…"));

  const draw = (data) => {
    const t = data.terms;
    const accept = el("button", { class: "btn btn--primary", type: "button" }, "Accept the agreement");
    accept.addEventListener("click", async () => {
      setBusy(accept, true);
      try { draw(await api.post(`${base}accept/`, {})); toast("Agreement accepted. You can now charge pickup and late fees.", { type: "success" }); }
      catch (err) { toast(err instanceof ApiError ? err.message : "That didn't work. Please try again.", { type: "error" }); setBusy(accept, false); }
    });
    const pay = data.pay_to;
    const due = data.statements.filter((s) => s.status === "DUE");
    box.replaceChildren(
      el("h2", {}, "Fee agreement"),
      el("p", {}, `You decide your own pickup fee and late-pickup fee. ServeFlow keeps ${pct(t.pickup_percent)} of each pickup fee and ${pct(t.late_percent)} of each late fee you collect, and you keep the rest. Customers pay you directly. Each week (Monday to Sunday) ServeFlow adds up its share, and you pay it by bank transfer.`),
      t.agreed
        ? el("p", { class: "muted" }, `Accepted on ${day(t.agreed_at)}.`)
        : el("div", { class: "stack" }, el("p", {}, el("strong", {}, "Accept this before you charge a pickup or late fee. "), "Nothing is shared until you do."), accept),
      el("p", {}, el("strong", {}, "This week so far: "), money(data.accruing.amount), `. `, el("strong", {}, "Owed now: "), money(data.owed.amount),
        data.owed.overdue ? ` (${data.owed.overdue} overdue)` : ""),
      due.length ? el("div", { class: "alert alert--info", role: "status" }, el("div", { class: "stack" },
        el("strong", {}, `Pay ${money(data.owed.amount)} by bank transfer`),
        pay ? el("span", {}, `${pay.bank_name}, ${pay.account_name}, account ${pay.account_number}. `, "Use each statement's reference below as the narration.")
          : el("span", {}, "ServeFlow hasn't added its bank details yet. Please contact ServeFlow.")))
        : null,
      data.statements.length
        ? el("div", { class: "table-wrap" }, el("table", {},
          el("thead", {}, el("tr", {}, ...["Week", "Orders", "Amount", "Reference", "Due", "Status"].map((h) => el("th", { scope: "col" }, h)))),
          el("tbody", {}, ...data.statements.map((s) => el("tr", {}, el("td", {}, `${day(s.week_start)} to ${day(s.week_end)}`), el("td", {}, String(s.order_count)),
            el("td", {}, el("strong", {}, money(s.amount))), el("td", {}, el("code", {}, s.reference)), el("td", {}, day(s.due_at)),
            el("td", {}, s.overdue ? "Overdue" : s.status === "PAID" ? "Paid" : s.status === "WAIVED" ? "Waived" : "Due"))))))
        : el("p", { class: "muted" }, "No weekly statements yet."),
      data.recent.length ? el("details", {}, el("summary", {}, "Latest fees counted"),
        el("ul", { class: "stack" }, ...data.recent.slice(0, 8).map((e) => el("li", {}, `${e.order}: ${e.kind === "LATE_FEE" ? "late fee" : "pickup fee"} ${money(e.fee)}, ServeFlow's ${pct(e.percent)} = ${money(e.amount)}`)))) : null);
  };

  api.get(base).then(draw).catch((err) => box.replaceChildren(el("h2", {}, "Fee agreement"), el("p", { class: "muted" }, err instanceof ApiError ? err.message : "Couldn't load this right now.")));
  return box;
}
