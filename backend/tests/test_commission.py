"""ServeFlow's share of pickup and late fees: agreement first, accrual once, weekly statements, owner monitoring."""
from datetime import timedelta
from decimal import Decimal

import pytest
from django.urls import reverse
from django.utils import timezone

from apps.orders.models import ActorType, LateFeeStatus, Order, OrderStatus
from apps.orders.workflow import change_status
from apps.platform_admin import commission
from apps.platform_admin.models import CommissionEntry, CommissionStatement, RevenueShare
from apps.restaurants.models import MembershipRole, Restaurant

LATE_POLICY = {"grace_minutes": 10, "fee_amount": "100", "interval_minutes": 15, "max_fee": "500"}


def code(response):
    return response.json()["error"]["code"]


@pytest.fixture
def fee_shop(shop):
    Restaurant.objects.filter(pk=shop.restaurant.pk).update(pickup_fee=Decimal("200.00"))
    return shop


def make_completed(fee_shop, place, n):
    response = place(fee_shop.restaurant, [(fee_shop.rice.pk, 1)], phone=f"+4420794{n:05d}")
    assert response.status_code == 201, response.content
    order = Order.objects.order_by("-id").first()
    assert order.pickup_fee == Decimal("200.00")
    Order.objects.filter(pk=order.pk).update(status=OrderStatus.SERVING, payment_status="PAID")
    return change_status(order=order, to_status=OrderStatus.COMPLETED, actor_type=ActorType.SYSTEM)


def agree(restaurant, make_user):
    return commission.accept(restaurant, make_user())


def test_nothing_accrues_before_the_restaurant_accepts_the_agreement(fee_shop, place):
    make_completed(fee_shop, place, 1)
    assert not CommissionEntry.objects.exists()


def test_a_completed_pickup_order_earns_servefulows_half_of_the_pickup_fee(fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    order = make_completed(fee_shop, place, 1)
    entry = CommissionEntry.objects.get(order=order)
    assert (entry.kind, entry.fee, entry.percent, entry.amount) == ("PICKUP_FEE", Decimal("200.00"), Decimal("50.00"), Decimal("100.00"))


def test_the_share_is_written_once_even_if_asked_twice(fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    order = make_completed(fee_shop, place, 1)
    commission.accrue_pickup(order)
    assert CommissionEntry.objects.filter(order=order).count() == 1


def test_a_collected_late_fee_earns_a_quarter_and_a_waived_one_earns_nothing(fee_shop, place, make_user, api_client, staff_login):
    agree(fee_shop.restaurant, make_user)
    collected, waived = make_completed(fee_shop, place, 1), make_completed(fee_shop, place, 2)
    for order in (collected, waived):
        Order.objects.filter(pk=order.pk).update(late_policy=LATE_POLICY, late_fee=Decimal("300.00"), late_fee_status=LateFeeStatus.DUE)
    staff_login(fee_shop.restaurant, MembershipRole.MANAGER)
    url = lambda o: reverse("staff-order-late-fee", kwargs={"slug": fee_shop.restaurant.slug, "public_id": o.public_id})  # noqa: E731
    assert api_client.post(url(collected), {"action": "paid"}, format="json").status_code == 200
    assert api_client.post(url(waived), {"action": "waive", "reason": "Customer was ill"}, format="json").status_code == 200
    late = CommissionEntry.objects.filter(kind="LATE_FEE")
    assert [(e.order_id, e.fee, e.percent, e.amount) for e in late] == [(collected.pk, Decimal("300.00"), Decimal("25.00"), Decimal("75.00"))]


def test_changing_a_rate_does_not_change_fees_already_earned(fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    order = make_completed(fee_shop, place, 1)
    commission.set_rates(fee_shop.restaurant.pk, make_user(), 30, 10)
    assert CommissionEntry.objects.get(order=order).amount == Decimal("100.00")
    later = make_completed(fee_shop, place, 2)
    assert CommissionEntry.objects.get(order=later).amount == Decimal("60.00")  # 30% of 200


def test_rates_must_be_between_0_and_100(fee_shop, make_user):
    from apps.common.exceptions import Conflict

    with pytest.raises(Conflict):
        commission.set_rates(fee_shop.restaurant.pk, make_user(), 101, 25)


def test_a_restaurant_must_accept_before_it_can_charge_a_fee(api_client, shop, staff_login):
    staff_login(shop.restaurant, MembershipRole.OWNER)
    url = reverse("restaurant-settings", kwargs={"slug": shop.restaurant.slug})
    refused = api_client.patch(url, {"pickup_fee": "150.00"}, format="json")
    assert refused.status_code == 400 and "fee agreement" in str(refused.json())
    assert api_client.post(reverse("billing-revenue-share-accept", kwargs={"slug": shop.restaurant.slug})).status_code == 200
    assert api_client.patch(url, {"pickup_fee": "150.00"}, format="json").status_code == 200
    assert api_client.patch(url, {"pickup_fee": "0.00"}, format="json").status_code == 200  # lowering to nothing never needs it


# ---------------------------------------------------------------- weekly statements
def entry(restaurant, order, amount, when, kind="PICKUP_FEE"):
    return CommissionEntry.objects.create(restaurant=restaurant, order=order, kind=kind, fee=amount * 2, percent=Decimal("50"), amount=amount, accrued_at=when)


def test_last_weeks_entries_become_one_statement_with_a_reference_and_a_due_date(fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    now = timezone.now()
    last_week = commission._utc(commission.week_start_date(now) - timedelta(days=5))  # inside the previous week
    a, b = make_completed(fee_shop, place, 1), make_completed(fee_shop, place, 2)
    CommissionEntry.objects.all().delete()
    entry(fee_shop.restaurant, a, Decimal("100.00"), last_week)
    entry(fee_shop.restaurant, b, Decimal("40.00"), last_week + timedelta(hours=3), kind="LATE_FEE")
    made = commission.close_weeks(fee_shop.restaurant, now)
    assert len(made) == 1
    statement = CommissionStatement.objects.get()
    assert statement.amount == Decimal("140.00") and statement.pickup_share == Decimal("100.00") and statement.late_share == Decimal("40.00")
    assert statement.reference.startswith("SF-CM-") and statement.status == "DUE" and statement.due_at > now - timedelta(days=7)
    assert commission.close_weeks(fee_shop.restaurant, now) == []  # closing again changes nothing
    assert CommissionStatement.objects.count() == 1 and not CommissionEntry.objects.filter(statement__isnull=True).exists()


def test_the_current_week_is_never_closed_early(fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    make_completed(fee_shop, place, 1)
    assert commission.close_weeks(fee_shop.restaurant) == []
    assert CommissionEntry.objects.filter(statement__isnull=True).count() == 1


# ---------------------------------------------------------------- the owner and the restaurant
@pytest.fixture
def owner(api_client, make_user):
    api_client.force_login(make_user(is_staff=True, is_superuser=True))
    return api_client


def test_the_owner_sees_each_restaurants_orders_sales_and_share(owner, fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    make_completed(fee_shop, place, 1)
    make_completed(fee_shop, place, 2)
    body = owner.get(reverse("platform-commission"), {"range": "this_week"}).json()
    row = next(r for r in body["rows"] if r["slug"] == fee_shop.restaurant.slug)
    assert row["orders"] == 2 and Decimal(row["pickup_fees"]) == Decimal("400.00") and Decimal(row["share"]) == Decimal("200.00")
    assert Decimal(row["accruing"]) == Decimal("200.00") and row["agreed"] is True
    assert Decimal(body["totals"]["share"]) == Decimal("200.00")
    assert owner.get(reverse("platform-commission"), {"range": "nonsense"}).status_code == 400


def test_the_owner_can_export_a_spreadsheet(owner, fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    make_completed(fee_shop, place, 1)
    response = owner.get(reverse("platform-commission-export"), {"range": "all"})
    assert response.status_code == 200 and response["Content-Type"].startswith("text/csv")
    assert fee_shop.restaurant.slug in response.content.decode() and "ServeFlow share" in response.content.decode()


def test_the_owner_marks_a_statement_paid_once(owner, fee_shop, place, make_user):
    agree(fee_shop.restaurant, make_user)
    order = make_completed(fee_shop, place, 1)
    CommissionEntry.objects.all().delete()
    entry(fee_shop.restaurant, order, Decimal("100.00"), commission._utc(commission.week_start_date(timezone.now()) - timedelta(days=3)))
    commission.close_weeks(fee_shop.restaurant)
    statement = CommissionStatement.objects.get()
    url = reverse("platform-commission-settle", kwargs={"pk": statement.pk})
    assert owner.post(url, {"status": "PAID"}, format="json").status_code == 200
    statement.refresh_from_db()
    assert statement.status == "PAID" and statement.paid_at and statement.confirmed_by
    assert code(owner.post(url, {"status": "PAID"}, format="json")) == "already_settled"


def test_only_the_platform_owner_sees_the_commission_pages(api_client, fee_shop, staff_login):
    staff_login(fee_shop.restaurant, MembershipRole.OWNER)
    assert api_client.get(reverse("platform-commission")).status_code == 403
    assert api_client.post(reverse("platform-commission-settle", kwargs={"pk": 1}), {"status": "PAID"}, format="json").status_code == 403
    assert api_client.post(reverse("platform-commission-rates", kwargs={"pk": fee_shop.restaurant.pk}), {"pickup_percent": 0, "late_percent": 0}, format="json").status_code == 403


def test_only_the_restaurant_owner_sees_its_own_statement(api_client, fee_shop, staff_login):
    url = reverse("billing-revenue-share", kwargs={"slug": fee_shop.restaurant.slug})
    staff_login(fee_shop.restaurant, MembershipRole.MANAGER)
    assert api_client.get(url).status_code == 403  # money pages are for the owner
    staff_login(fee_shop.restaurant, MembershipRole.OWNER)
    body = api_client.get(url).json()
    assert body["terms"]["pickup_percent"] == "50.00" and body["terms"]["late_percent"] == "25.00" and body["terms"]["agreed"] is False
