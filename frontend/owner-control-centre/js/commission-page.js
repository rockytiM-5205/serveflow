/* Owner > Billing > Commission. Every restaurant's orders, sales, fees and ServeFlow's share, plus the weekly statements to mark paid.
 * All numbers come from /api/v1/platform/commission/; nothing here is calculated or invented in the browser. */
import { el, toast } from "../../shared/js/ui.js";
import { buildForm } from "../../shared/js/form-builder.js";
import { confirmAction, dl, errorPanel, fmtDate, fmtMoney, fmtNumber, kpi, openDrawer, pageHead, segmented, skeleton, statusBadge } from "./components.js";
import { platform } from "./platform-api.js";

const RANGES = [["this_week", "This week"], ["last_week", "Last week"], ["this_month", "This month"], ["all", "All time"]];
const money = (v) => fmtMoney(v, "NGN");

function statementTable(statements, reload) {
  if (!statements.length) return el("p", { class: "muted" }, "No weekly statements yet. A week is closed the first time anyone looks after it ends.");
  return el("div", { class: "table-wrap" }, el("table", { class: "oc-table" },
    el("thead", {}, el("tr", {}, ...["Week", "Orders", "Amount", "Reference", "Due", "Status", ""].map((h) => el("th", { scope: "col" }, h)))),
    el("tbody", {}, ...statements.map((s) => el("tr", {},
      el("td", {}, `${fmtDate(s.week_start)} to ${fmtDate(s.week_end)}`), el("td", {}, fmtNumber(s.order_count)), el("td", {}, el("strong", {}, money(s.amount))),
      el("td", {}, el("code", {}, s.reference)), el("td", {}, fmtDate(s.due_at)), el("td", {}, s.overdue ? statusBadge("overdue") : statusBadge(s.status)),
      el("td", {}, s.status === "DUE" ? el("button", { class: "btn btn--secondary btn--sm", type: "button", onclick: () => confirmAction({
        title: `Mark ${s.reference} as paid?`, message: `Only do this after you have seen ${money(s.amount)} arrive in your bank account with this reference.`, confirmLabel: "Mark as paid", danger: false,
        run: () => platform.action("commission/statements", s.id, "settle", { status: "PAID" }), success: "Marked as paid.",
      }).then((ok) => ok && reload()) }, "Mark as paid") : null))))));
}

async function openRestaurant(row, reload) {
  const { body } = openDrawer(row.name);
  body.append(skeleton(3));
  const render = async () => {
    try {
      const data = await platform.detail("commission", row.restaurant_id);
      const rates = buildForm({
        idPrefix: "rates", submitLabel: "Save rates", values: { pickup_percent: String(Number(data.terms.pickup_percent)), late_percent: String(Number(data.terms.late_percent)) },
        fields: [
          { name: "pickup_percent", label: "ServeFlow's share of pickup fees (%)", type: "text", inputmode: "decimal", hint: "Applies to fees earned from now on. Fees already earned keep their rate.",
            validate: (v) => (/^\d{1,3}(\.\d{1,2})?$/.test(v.trim()) && Number(v) <= 100 ? null : "Enter a number from 0 to 100.") },
          { name: "late_percent", label: "ServeFlow's share of collected late fees (%)", type: "text", inputmode: "decimal",
            validate: (v) => (/^\d{1,3}(\.\d{1,2})?$/.test(v.trim()) && Number(v) <= 100 ? null : "Enter a number from 0 to 100.") },
        ],
        submit: (v) => platform.action("commission", row.restaurant_id, "rates", { pickup_percent: v.pickup_percent.trim(), late_percent: v.late_percent.trim() }),
        onSuccess: () => { toast("Rates saved.", { type: "success" }); render(); reload(); },
      });
      body.replaceChildren(
        dl([["Agreement", data.terms.agreed ? `Accepted ${fmtDate(data.terms.agreed_at, { time: true })}` : "Not accepted yet. Nothing accrues until the owner accepts."],
          ["Accruing this week", money(data.accruing.amount)], ["Owed now", `${money(data.owed.amount)} (${data.owed.statements} statement${data.owed.statements === 1 ? "" : "s"}${data.owed.overdue ? `, ${data.owed.overdue} overdue` : ""})`]]),
        el("h3", {}, "Weekly statements"), statementTable(data.statements, render),
        el("h3", {}, "Latest fees earned"),
        data.recent.length ? el("ul", { class: "stack" }, ...data.recent.map((e) => el("li", {}, `${e.order}: ${e.kind === "LATE_FEE" ? "late fee" : "pickup fee"} ${money(e.fee)}, ServeFlow's ${Number(e.percent)}% = `, el("strong", {}, money(e.amount)), ` on ${fmtDate(e.accrued_at, { time: true })}`)))
          : el("p", { class: "muted" }, "No fees earned yet."),
        el("h3", {}, "Rates for this restaurant"), rates.form);
    } catch (err) { body.replaceChildren(errorPanel(err, { what: "This restaurant's commission", endpoint: "GET /api/v1/platform/commission/<id>/", retry: render })); }
  };
  render();
}

export function commission() {
  const node = el("div", { class: "stack" });
  const content = el("div", { class: "stack" }, skeleton(3));
  let range = "this_week";
  const load = async () => {
    content.replaceChildren(skeleton(3));
    try {
      const data = await platform.list("commission", `?range=${range}`);
      const t = data.totals;
      const table = data.rows.length ? el("div", { class: "table-wrap" }, el("table", { class: "oc-table" },
        el("thead", {}, el("tr", {}, ...["Restaurant", "Orders", "Sales", "Pickup fees", "Late fees", "Your share", "Owed now", "Accruing", "Paid to date"].map((h) => el("th", { scope: "col" }, h)))),
        el("tbody", {}, ...data.rows.map((r) => el("tr", { class: "oc-row--click", tabindex: "0", onclick: () => openRestaurant(r, load) },
          el("td", {}, el("strong", {}, r.name), r.agreed ? null : el("small", { class: "muted", style: "display:block" }, "Agreement not accepted"), r.overdue ? statusBadge("overdue") : null),
          el("td", {}, fmtNumber(r.orders)), el("td", {}, money(r.sales)), el("td", {}, money(r.pickup_fees)), el("td", {}, money(r.late_fees)),
          el("td", {}, el("strong", {}, money(r.share))), el("td", {}, money(r.owed)), el("td", {}, money(r.accruing)), el("td", {}, money(r.paid))))),
        el("tfoot", {}, el("tr", {}, el("th", { scope: "row" }, "Total"), el("th", {}, fmtNumber(t.orders)), el("th", {}, money(t.sales)), el("th", {}, money(t.pickup_fees)), el("th", {}, money(t.late_fees)),
          el("th", {}, money(t.share)), el("th", {}, money(t.owed)), el("th", {}, money(t.accruing)), el("th", {}, money(t.paid))))))
        : el("p", { class: "muted" }, "No restaurants have earned fees in this range yet.");
      content.replaceChildren(
        el("div", { class: "oc-kpis" }, kpi("Your share (this range)", money(t.share), "Pickup and collected late fees"), kpi("Owed to you now", money(t.owed), "Weekly statements not yet paid"),
          kpi("Accruing this week", money(t.accruing), "Closes into a statement on Monday"), kpi("Paid to date", money(t.paid), "Confirmed by you")),
        table, el("p", { class: "muted" }, "Orders and sales count completed orders in the range. Your share counts fees earned in the range. Tap a restaurant to see its statements and set its rates."));
    } catch (err) { content.replaceChildren(errorPanel(err, { what: "Commission", endpoint: "GET /api/v1/platform/commission/", retry: load })); }
  };
  const exportLink = el("a", { class: "btn btn--secondary btn--sm", href: `/api/v1/platform/commission/export/?range=${range}`, download: "" }, "Download spreadsheet");
  const picker = segmented("Range", RANGES, range, (key) => { range = key; exportLink.href = `/api/v1/platform/commission/export/?range=${key}`; load(); });
  node.append(pageHead("Commission", "ServeFlow's share of pickup and late-pickup fees, per restaurant. Restaurants pay each week's statement by bank transfer; you confirm it here.", el("div", { class: "row" }, picker, exportLink)), content);
  load();
  return { node };
}
