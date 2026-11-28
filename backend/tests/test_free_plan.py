"""The Free plan: no end date, a limit on orders per day, never locked, and the owner's way onto it."""
from datetime import timedelta

import pytest
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.orders.models import Order
from apps.platform_admin import locks, services, usage
from apps.platform_admin.models import OrderUsage, Plan, Subscription


def code(response):
    return response.json()["error"]["code"]


@pytest.fixture
def free(db):
    """The built-in Free plan with a limit of 2 orders a day."""
    plan = services.trial_plan()
    plan.daily_order_limit = 2
    plan.save()
    return plan


@pytest.fixture
def on_free(shop, free):
    return services.start_trial(shop.restaurant)


def order(place, shop, n):
    return place(shop.restaurant, [(shop.rice.pk, 1)], phone=f"+4420794609{n:02d}")


def test_a_new_restaurant_starts_on_the_free_plan_with_no_end_date(on_free):
    assert on_free.status == "FREE" and on_free.trial_ends_at is None
    assert on_free.current_period_end > timezone.now() + timedelta(days=365 * 10)
    assert locks.is_locked(on_free.status, on_free.current_period_end) is False


def test_without_a_daily_limit_the_free_plan_is_still_a_time_limited_trial(shop):
    plan = services.trial_plan()
    assert plan.daily_order_limit is None
    assert services.start_trial(shop.restaurant).status == "TRIAL"


def test_orders_over_the_daily_limit_are_refused_with_a_friendly_message(shop, on_free, place):
    assert order(place, shop, 1).status_code == 201
    assert order(place, shop, 2).status_code == 201
    third = order(place, shop, 3)
    assert third.status_code == 402 and code(third) == "ORDER_LIMIT_REACHED"
    assert "try again tomorrow" in third.json()["error"]["message"]
    assert third.json()["error"]["details"]["daily_limit"] == 2


def test_rejecting_an_order_gives_its_place_back(shop, on_free, place):
    order(place, shop, 1)
    order(place, shop, 2)
    Order.objects.filter(pk=Order.objects.order_by("id").first().pk).update(status="REJECTED")
    assert order(place, shop, 3).status_code == 201


def test_an_order_nobody_pays_for_stops_holding_a_place_after_half_an_hour(shop, on_free, place):
    order(place, shop, 1)
    order(place, shop, 2)
    Order.objects.update(created_at=timezone.now() - timedelta(minutes=31))  # both are old and unpaid
    assert order(place, shop, 3).status_code == 201


def test_paid_orders_keep_their_place_all_day(shop, on_free, place):
    order(place, shop, 1)
    order(place, shop, 2)
    Order.objects.update(payment_status="PAID")  # paid orders count whatever their age
    assert order(place, shop, 3).status_code == 402


def test_yesterdays_orders_do_not_count_today(shop, on_free, place):
    order(place, shop, 1)
    order(place, shop, 2)
    Order.objects.update(payment_status="PAID", created_at=timezone.now() - timedelta(hours=26))
    assert order(place, shop, 3).status_code == 201  # the restaurant's day is midnight to midnight in its own timezone


def test_the_daily_summary_says_how_many_are_left_and_when_it_resets(shop, on_free, place):
    order(place, shop, 1)
    summary = usage.daily_summary(shop.restaurant, Subscription.objects.get(restaurant=shop.restaurant))
    assert summary["limit"] == 2 and summary["used"] == 1 and summary["remaining"] == 1 and summary["limit_reached"] is False
    assert summary["resets_at"] > timezone.now()


def test_completed_free_orders_never_count_as_overage(shop, on_free, place):
    for n in range(1, 3):
        order(place, shop, n)
    for placed in Order.objects.all():
        Order.objects.filter(pk=placed.pk).update(status="COMPLETED", payment_status="PAID")
        usage.record_completion(Order.objects.get(pk=placed.pk))
    assert OrderUsage.objects.filter(charged_to="OVERAGE").count() == 0


def test_the_pricing_page_can_show_the_free_plan(api_client, free):
    body = api_client.get(reverse("billing-public-plans")).json()
    assert body["free_plan"] == {"name": "Free", "daily_order_limit": 2}


def test_no_free_plan_is_advertised_when_it_has_no_daily_limit(api_client, db):
    services.trial_plan()
    assert api_client.get(reverse("billing-public-plans")).json()["free_plan"] is None


# ---------------------------------------------------------------- the owner
@pytest.fixture
def owner(api_client, make_user):
    api_client.force_login(make_user(is_staff=True, is_superuser=True))
    return api_client


def test_the_owner_can_set_the_daily_limit_on_the_free_plan_only(owner, db):
    free = services.trial_plan()
    ok = owner.patch(reverse("platform-plan", kwargs={"pk": free.pk}), {"daily_order_limit": 5}, format="json")
    assert ok.status_code == 200 and Plan.objects.get(pk=free.pk).daily_order_limit == 5
    paid = Plan.objects.create(name="Pro", interval="MONTHLY", price="10.00", included_orders=100, included_requests=1000, rate_limit_per_minute=60)
    bad = owner.patch(reverse("platform-plan", kwargs={"pk": paid.pk}), {"daily_order_limit": 5}, format="json")
    assert bad.status_code == 400


def test_the_owner_can_move_a_trial_restaurant_onto_the_free_plan(owner, shop, free):
    services.trial_plan()
    Plan.objects.filter(pk=free.pk).update(daily_order_limit=None)  # a trial first
    trial = services.start_trial(shop.restaurant)
    assert trial.status == "TRIAL"
    Plan.objects.filter(pk=free.pk).update(daily_order_limit=2)
    moved = owner.post(reverse("platform-customer-free", kwargs={"pk": shop.restaurant.pk}))
    assert moved.status_code == 200
    sub = Subscription.objects.get(restaurant=shop.restaurant)
    assert sub.status == "FREE" and sub.trial_ends_at is None
    assert owner.post(reverse("platform-customer-free", kwargs={"pk": shop.restaurant.pk})).status_code == 409  # already free


def test_moving_to_free_is_refused_for_a_paying_restaurant_or_when_no_limit_is_set(owner, shop, free):
    Subscription.objects.create(restaurant=shop.restaurant, plan=Plan.objects.create(
        name="Pro", interval="MONTHLY", price="10.00", included_orders=100, included_requests=1000, rate_limit_per_minute=60),
        status="ACTIVE", started_at=timezone.now(), current_period_start=timezone.now(), current_period_end=timezone.now() + timedelta(days=20))
    assert code(owner.post(reverse("platform-customer-free", kwargs={"pk": shop.restaurant.pk}))) == "customer_is_paying"
    Plan.objects.filter(pk=free.pk).update(daily_order_limit=None)
    assert code(owner.post(reverse("platform-customer-free", kwargs={"pk": shop.restaurant.pk}))) == "free_plan_not_set"


def test_extending_a_free_restaurants_access_is_refused(shop, on_free):
    from apps.common.exceptions import Conflict
    from apps.platform_admin import customers

    with pytest.raises(Conflict):
        customers.extend_access(shop.restaurant.pk, None, 7)
