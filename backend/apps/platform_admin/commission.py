"""ServeFlow's share of pickup fees and late-pickup fees.

How the money works. Customers pay the restaurant directly, so ServeFlow never holds the fee. Instead, each time a fee is earned a
CommissionEntry records ServeFlow's share (a pickup fee when the order is completed, a late fee when staff mark it collected). Each
Monday the previous week (Monday to Sunday, Nigerian time) becomes a CommissionStatement the restaurant pays by bank transfer with
the statement's reference; the platform owner marks it paid after seeing the transfer. There is no scheduler: weeks are closed the
first time anyone looks (close_weeks), which is idempotent.

Nothing accrues before the restaurant owner has accepted the agreement (RevenueShare.agreed_at). Rates are copied onto each entry
when it is written, so changing a rate never alters what was already earned. Amounts round half up to the kobo.
"""
import csv
import io
import secrets
from datetime import datetime, time, timedelta
from datetime import timezone as dt_timezone
from decimal import ROUND_HALF_UP, Decimal
from zoneinfo import ZoneInfo

from django.conf import settings
from django.db import transaction
from django.db.models import Count, Q, Sum
from django.shortcuts import get_object_or_404
from django.utils import timezone

from apps.common.exceptions import Conflict
from apps.restaurants.models import Restaurant

from .models import CommissionEntry, CommissionStatement, RevenueShare
from .services import audit

TWO = Decimal("0.01")
ZONE = ZoneInfo("Africa/Lagos")
TERMS_VERSION = 1


def default_percent(kind) -> Decimal:
    if kind == CommissionEntry.Kind.LATE_FEE:
        return Decimal(str(getattr(settings, "PLATFORM_LATE_SHARE_PERCENT", 25)))
    return Decimal(str(getattr(settings, "PLATFORM_PICKUP_SHARE_PERCENT", 50)))


def share_for(restaurant) -> RevenueShare:
    share, _ = RevenueShare.objects.get_or_create(
        restaurant=restaurant,
        defaults={"pickup_percent": default_percent(CommissionEntry.Kind.PICKUP_FEE), "late_percent": default_percent(CommissionEntry.Kind.LATE_FEE)},
    )
    return share


def has_agreed(restaurant) -> bool:
    return RevenueShare.objects.filter(restaurant=restaurant, agreed_at__isnull=False).exists()


def _round(value) -> Decimal:
    return Decimal(value).quantize(TWO, rounding=ROUND_HALF_UP)


# ---------------------------------------------------------------- weeks
def week_start_date(moment):
    """The Monday (a date) of the Nigerian-time week that `moment` falls in."""
    local = moment.astimezone(ZONE).date()
    return local - timedelta(days=local.weekday())


def _utc(day):
    return datetime.combine(day, time.min, tzinfo=ZONE).astimezone(dt_timezone.utc)


def range_bounds(key, now=None):
    """(start, end) in UTC for the owner's range choices; end is exclusive; None means unbounded."""
    now = now or timezone.now()
    this_monday = week_start_date(now)
    if key == "last_week":
        return _utc(this_monday - timedelta(days=7)), _utc(this_monday)
    if key == "this_month":
        first = now.astimezone(ZONE).date().replace(day=1)
        return _utc(first), None
    if key == "all":
        return None, None
    return _utc(this_monday), None  # this_week


# ---------------------------------------------------------------- accrual
def _accrue(order, kind, fee, now):
    share = RevenueShare.objects.filter(restaurant_id=order.restaurant_id, agreed_at__isnull=False, agreed_at__lte=now).first()
    if share is None or fee <= 0:
        return None
    percent = share.late_percent if kind == CommissionEntry.Kind.LATE_FEE else share.pickup_percent
    amount = _round(Decimal(fee) * percent / 100)
    entry, _ = CommissionEntry.objects.get_or_create(
        order=order, kind=kind,
        defaults={"restaurant_id": order.restaurant_id, "fee": fee, "percent": percent, "amount": amount, "accrued_at": now},
    )
    return entry


def accrue_pickup(order, now=None):
    """Called when an order is completed, in the same transaction. A no-op without a pickup fee or an accepted agreement."""
    return _accrue(order, CommissionEntry.Kind.PICKUP_FEE, order.pickup_fee, now or timezone.now())


def accrue_late(order, now=None):
    """Called when staff mark a late fee collected (waived fees earn ServeFlow nothing)."""
    return _accrue(order, CommissionEntry.Kind.LATE_FEE, order.late_fee, now or timezone.now())


# ---------------------------------------------------------------- weekly statements
def _new_reference():
    for _ in range(5):
        reference = f"SF-CM-{secrets.token_hex(4).upper()}"
        if not CommissionStatement.objects.filter(reference=reference).exists():
            return reference
    raise RuntimeError("Could not make a unique statement reference.")


def close_weeks(restaurant=None, now=None):
    """Turn every finished week's loose entries into a statement. Safe to call any time, from several places at once."""
    now = now or timezone.now()
    cutoff = _utc(week_start_date(now))  # the current week is still open
    loose = CommissionEntry.objects.filter(statement__isnull=True, accrued_at__lt=cutoff)
    if restaurant is not None:
        loose = loose.filter(restaurant=restaurant)
    restaurant_ids = set(loose.values_list("restaurant_id", flat=True))
    made = []
    for rid in restaurant_ids:
        with transaction.atomic():
            RevenueShare.objects.select_for_update().filter(restaurant_id=rid).first()  # one closer at a time per restaurant
            entries = list(CommissionEntry.objects.select_for_update().filter(restaurant_id=rid, statement__isnull=True, accrued_at__lt=cutoff))
            weeks = {}
            for entry in entries:
                weeks.setdefault(week_start_date(entry.accrued_at), []).append(entry)
            for monday, rows in sorted(weeks.items()):
                pickup = sum((e.amount for e in rows if e.kind == CommissionEntry.Kind.PICKUP_FEE), Decimal("0"))
                late = sum((e.amount for e in rows if e.kind == CommissionEntry.Kind.LATE_FEE), Decimal("0"))
                existing = CommissionStatement.objects.filter(restaurant_id=rid, week_start=monday).first()
                if existing is not None:  # a statement for that week already exists (entries that arrived later): fold them in
                    existing.pickup_share += pickup
                    existing.late_share += late
                    existing.amount += pickup + late
                    existing.order_count += len({e.order_id for e in rows})
                    if existing.status == CommissionStatement.Status.PAID:
                        existing.status, existing.paid_at = CommissionStatement.Status.DUE, None  # more is owed than was paid
                    existing.save()
                    statement = existing
                else:
                    statement = CommissionStatement.objects.create(
                        restaurant_id=rid, week_start=monday, week_end=monday + timedelta(days=6), order_count=len({e.order_id for e in rows}),
                        pickup_share=pickup, late_share=late, amount=pickup + late, reference=_new_reference(),
                        due_at=_utc(monday + timedelta(days=7)) + timedelta(days=int(getattr(settings, "COMMISSION_DUE_DAYS", 3))),
                    )
                CommissionEntry.objects.filter(pk__in=[e.pk for e in rows]).update(statement=statement)
                made.append(statement)
    return made


# ---------------------------------------------------------------- agreement and rates
def accept(restaurant, user):
    with transaction.atomic():
        share = RevenueShare.objects.select_for_update().get(pk=share_for(restaurant).pk)
        if share.agreed_at is None:
            share.agreed_at, share.agreed_by = timezone.now(), user
            share.save(update_fields=["agreed_at", "agreed_by", "updated_at"])
            audit(user, "commission.agreed", "restaurant", restaurant.pk, f"{restaurant.slug} accepted the fee agreement ({share.pickup_percent}% pickup, {share.late_percent}% late)")
    return share


def set_rates(restaurant_id, actor, pickup_percent, late_percent):
    for name, value in (("pickup_percent", pickup_percent), ("late_percent", late_percent)):
        try:
            number = Decimal(str(value))
        except Exception:  # noqa: BLE001
            raise Conflict(f"{name} must be a number.", code="invalid_rate") from None
        if not Decimal("0") <= number <= Decimal("100"):
            raise Conflict(f"{name} must be between 0 and 100.", code="invalid_rate")
    restaurant = get_object_or_404(Restaurant, pk=restaurant_id)
    with transaction.atomic():
        share = RevenueShare.objects.select_for_update().get(pk=share_for(restaurant).pk)
        share.pickup_percent, share.late_percent = Decimal(str(pickup_percent)), Decimal(str(late_percent))
        share.save(update_fields=["pickup_percent", "late_percent", "updated_at"])
        audit(actor, "commission.rates_changed", "restaurant", restaurant.pk, f"{restaurant.slug}: {share.pickup_percent}% pickup, {share.late_percent}% late (applies to fees earned from now on)")
    return share


def settle(statement_id, actor, status):
    if status not in (CommissionStatement.Status.PAID, CommissionStatement.Status.WAIVED):
        raise Conflict("Choose PAID or WAIVED.", code="invalid_status")
    with transaction.atomic():
        statement = get_object_or_404(CommissionStatement.objects.select_for_update(), pk=statement_id)
        if statement.status != CommissionStatement.Status.DUE:
            raise Conflict("This statement is already settled.", code="already_settled", details={"status": statement.status})
        statement.status, statement.paid_at, statement.confirmed_by = status, timezone.now(), actor
        statement.save(update_fields=["status", "paid_at", "confirmed_by"])
        audit(actor, f"commission.{status.lower()}", "statement", statement.pk, f"{statement.restaurant.slug} {statement.reference} {statement.amount}")
    return statement


# ---------------------------------------------------------------- what people see
def _statement_row(s, now):
    return {
        "id": s.pk, "reference": s.reference, "week_start": s.week_start, "week_end": s.week_end, "order_count": s.order_count,
        "pickup_share": s.pickup_share, "late_share": s.late_share, "amount": s.amount, "status": s.status, "due_at": s.due_at,
        "paid_at": s.paid_at, "overdue": s.status == CommissionStatement.Status.DUE and s.due_at < now,
    }


def _money(value):
    return value or Decimal("0.00")


def restaurant_view(restaurant, pay_to=None, now=None):
    """Everything one restaurant (or the owner looking at it) needs: the terms, what is accruing, the statements, the latest entries."""
    now = now or timezone.now()
    close_weeks(restaurant, now)
    share = share_for(restaurant)
    loose = CommissionEntry.objects.filter(restaurant=restaurant, statement__isnull=True)
    statements = list(CommissionStatement.objects.filter(restaurant=restaurant)[:26])
    due = [s for s in statements if s.status == CommissionStatement.Status.DUE]
    recent = CommissionEntry.objects.filter(restaurant=restaurant).select_related("order").order_by("-accrued_at")[:20]
    return {
        "terms": {"pickup_percent": share.pickup_percent, "late_percent": share.late_percent, "agreed": share.agreed_at is not None, "agreed_at": share.agreed_at, "version": TERMS_VERSION},
        "accruing": {"since": week_start_date(now), "amount": _money(loose.aggregate(v=Sum("amount"))["v"]), "entries": loose.count()},
        "owed": {"amount": _money(sum((s.amount for s in due), Decimal("0.00"))), "statements": len(due), "overdue": sum(1 for s in due if s.due_at < now)},
        "statements": [_statement_row(s, now) for s in statements],
        "recent": [{"order": e.order.code, "kind": e.kind, "fee": e.fee, "percent": e.percent, "amount": e.amount, "accrued_at": e.accrued_at} for e in recent],
        "pay_to": pay_to,
    }


def summary(range_key="this_week", now=None):
    """Per restaurant: orders, sales, fees and ServeFlow's share in the range, plus what is owed right now (not range-limited)."""
    from apps.orders.models import LateFeeStatus, Order, OrderStatus

    now = now or timezone.now()
    close_weeks(None, now)
    start, end = range_bounds(range_key, now)
    orders = Order.objects.filter(status=OrderStatus.COMPLETED, completed_at__isnull=False)
    entries = CommissionEntry.objects.all()
    if start:
        orders, entries = orders.filter(completed_at__gte=start), entries.filter(accrued_at__gte=start)
    if end:
        orders, entries = orders.filter(completed_at__lt=end), entries.filter(accrued_at__lt=end)
    order_rows = {r["restaurant_id"]: r for r in orders.values("restaurant_id").annotate(
        orders=Count("id"), sales=Sum("subtotal"), pickup_fees=Sum("pickup_fee"), late_fees=Sum("late_fee", filter=Q(late_fee_status=LateFeeStatus.PAID)))}
    share_rows = {r["restaurant_id"]: r for r in entries.values("restaurant_id").annotate(
        pickup=Sum("amount", filter=Q(kind=CommissionEntry.Kind.PICKUP_FEE)), late=Sum("amount", filter=Q(kind=CommissionEntry.Kind.LATE_FEE)))}
    owed = {r["restaurant_id"]: r["v"] for r in CommissionStatement.objects.filter(status=CommissionStatement.Status.DUE).values("restaurant_id").annotate(v=Sum("amount"))}
    accruing = {r["restaurant_id"]: r["v"] for r in CommissionEntry.objects.filter(statement__isnull=True).values("restaurant_id").annotate(v=Sum("amount"))}
    paid = {r["restaurant_id"]: r["v"] for r in CommissionStatement.objects.filter(status=CommissionStatement.Status.PAID).values("restaurant_id").annotate(v=Sum("amount"))}
    overdue = set(CommissionStatement.objects.filter(status=CommissionStatement.Status.DUE, due_at__lt=now).values_list("restaurant_id", flat=True))
    agreed = {s.restaurant_id: s for s in RevenueShare.objects.all()}
    ids = set(order_rows) | set(share_rows) | set(owed) | set(accruing) | set(agreed)
    names = {r.pk: r for r in Restaurant.objects.filter(pk__in=ids)}
    rows = []
    for rid in ids:
        o, s, share = order_rows.get(rid, {}), share_rows.get(rid, {}), agreed.get(rid)
        pickup, late = _money(s.get("pickup")), _money(s.get("late"))
        rows.append({
            "restaurant_id": rid, "name": names[rid].name, "slug": names[rid].slug, "orders": o.get("orders", 0), "sales": _money(o.get("sales")),
            "pickup_fees": _money(o.get("pickup_fees")), "late_fees": _money(o.get("late_fees")), "share": pickup + late,
            "share_pickup": pickup, "share_late": late, "owed": _money(owed.get(rid)), "accruing": _money(accruing.get(rid)), "paid": _money(paid.get(rid)),
            "overdue": rid in overdue, "agreed": bool(share and share.agreed_at),
            "pickup_percent": share.pickup_percent if share else default_percent(CommissionEntry.Kind.PICKUP_FEE),
            "late_percent": share.late_percent if share else default_percent(CommissionEntry.Kind.LATE_FEE),
        })
    rows.sort(key=lambda r: (-r["sales"], r["name"].lower()))
    keys = ("orders", "sales", "pickup_fees", "late_fees", "share", "owed", "accruing", "paid")
    totals = {k: sum((r[k] for r in rows), 0 if k == "orders" else Decimal("0.00")) for k in keys}
    return {"range": range_key, "rows": rows, "totals": totals, "generated_at": now}


def export_csv(range_key="this_week", now=None) -> str:
    data = summary(range_key, now)
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["Restaurant", "Account ID", "Orders", "Sales", "Pickup fees", "Late fees collected", "ServeFlow share", "Owed now", "Accruing this week", "Paid to date", "Agreement accepted", "Pickup %", "Late %"])
    for r in data["rows"]:
        writer.writerow([r["name"], r["slug"], r["orders"], r["sales"], r["pickup_fees"], r["late_fees"], r["share"], r["owed"], r["accruing"], r["paid"], "yes" if r["agreed"] else "no", r["pickup_percent"], r["late_percent"]])
    return out.getvalue()
