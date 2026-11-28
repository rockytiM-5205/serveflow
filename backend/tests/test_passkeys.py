"""Passkey sign-in: a password alone never opens an account that has a passkey. The webauthn library is replaced by small fakes here;
the real cryptography is the library's job and is checked by trying it on a real device (docs/passkeys.md)."""
import time

import pytest
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts import passkeys
from apps.accounts.models import Passkey

PASSWORD = "s3cret-pass-123"  # the value the conftest factory uses

CRED = passkeys._b64(b"cred-id-1")


@pytest.fixture(autouse=True)
def fake_library(monkeypatch):
    monkeypatch.setattr(passkeys, "_registration_options", lambda user, ids: (b"reg-challenge", {"challenge": "reg"}))
    monkeypatch.setattr(passkeys, "_verify_registration", lambda credential, challenge: (b"cred-id-1", b"public-key", 0))
    monkeypatch.setattr(passkeys, "_authentication_options", lambda ids: (b"auth-challenge", {"challenge": "auth"}))
    monkeypatch.setattr(passkeys, "_verify_authentication", lambda credential, challenge, key, count: count + 1)


@pytest.fixture
def owner(make_user):
    return make_user(is_staff=True, is_superuser=True)


@pytest.fixture
def owner_with_passkey(owner):
    Passkey.objects.create(user=owner, credential_id=CRED, public_key=b"public-key", name="My phone")
    return owner


def sign_in(client, user):
    return client.post(reverse("auth-login"), {"email": user.email, "password": PASSWORD}, format="json")


def owner_page(client):
    return client.get(reverse("platform-overview"))


def test_someone_without_a_passkey_signs_in_exactly_as_before(owner):
    client = APIClient()
    assert sign_in(client, owner).status_code == 200
    assert owner_page(client).status_code == 200


def test_a_password_alone_does_not_open_an_account_that_has_a_passkey(owner_with_passkey):
    client = APIClient()
    response = sign_in(client, owner_with_passkey)
    assert response.status_code == 200 and response.json()["passkey_required"] is True and response.json()["options"]
    assert client.get(reverse("auth-me")).status_code == 401  # no session user yet
    assert owner_page(client).status_code in (401, 403)


def test_the_passkey_finishes_the_sign_in_and_opens_the_owner_area(owner_with_passkey):
    client = APIClient()
    sign_in(client, owner_with_passkey)
    done = client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json")
    assert done.status_code == 200 and done.json()["user"]["email"] == owner_with_passkey.email
    assert owner_page(client).status_code == 200
    assert Passkey.objects.get(credential_id=CRED).sign_count == 1  # the counter moved forward


def test_a_wrong_or_missing_passkey_does_not_sign_anyone_in(owner_with_passkey, monkeypatch):
    client = APIClient()
    sign_in(client, owner_with_passkey)
    assert client.post(reverse("auth-passkey-login"), {"credential": {"id": "not-registered"}}, format="json").status_code == 401
    assert client.get(reverse("auth-me")).status_code == 401

    def refuse(*args):
        raise ValueError("bad signature")

    sign_in(client, owner_with_passkey)
    monkeypatch.setattr(passkeys, "_verify_authentication", refuse)
    assert client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json").status_code == 401
    assert client.get(reverse("auth-me")).status_code == 401


def test_the_passkey_step_expires_and_cannot_be_started_without_a_password(owner_with_passkey):
    client = APIClient()
    assert client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json").status_code == 401  # never typed a password
    sign_in(client, owner_with_passkey)
    session = client.session
    session[passkeys.PENDING] = {**session[passkeys.PENDING], "at": time.time() - 3600}
    session.save()
    assert client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json").status_code == 401


def test_too_many_wrong_tries_close_the_window(owner_with_passkey, monkeypatch):
    client = APIClient()
    sign_in(client, owner_with_passkey)
    monkeypatch.setattr(passkeys, "_verify_authentication", lambda *a: (_ for _ in ()).throw(ValueError("no")))
    for _ in range(passkeys.MAX_TRIES):
        client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json")
    monkeypatch.setattr(passkeys, "_verify_authentication", lambda credential, challenge, key, count: count + 1)
    assert client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json").status_code == 401  # even a good one now


def test_a_session_made_without_the_passkey_step_cannot_use_the_owner_area(owner_with_passkey):
    client = APIClient()
    client.force_login(owner_with_passkey)  # for example a session from the Django admin form
    assert owner_page(client).status_code == 403
    assert client.get(reverse("auth-passkeys")).status_code == 403


def test_registering_a_device_then_keeps_the_current_session_trusted(owner):
    client = APIClient()
    sign_in(client, owner)
    begin = client.post(reverse("auth-passkey-register-begin"), format="json")
    assert begin.status_code == 200 and begin.json()["options"]
    done = client.post(reverse("auth-passkey-register-finish"), {"credential": {"id": CRED}, "name": "Work laptop"}, format="json")
    assert done.status_code == 201 and Passkey.objects.get(user=owner).name == "Work laptop"
    assert owner_page(client).status_code == 200  # still allowed in: they just proved they hold the device
    assert owner_page(_logged_in_without_passkey(owner)).status_code == 403  # a brand-new session now needs the passkey too


def _logged_in_without_passkey(user):
    client = APIClient()
    client.force_login(user)
    return client


def test_registering_without_starting_first_is_refused(owner):
    client = APIClient()
    sign_in(client, owner)
    assert client.post(reverse("auth-passkey-register-finish"), {"credential": {"id": CRED}}, format="json").status_code == 400


def test_a_device_can_be_listed_and_removed(owner_with_passkey):
    client = APIClient()
    sign_in(client, owner_with_passkey)
    client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json")
    rows = client.get(reverse("auth-passkeys")).json()["results"]
    assert [r["name"] for r in rows] == ["My phone"]
    assert client.delete(reverse("auth-passkey", kwargs={"pk": rows[0]["id"]})).status_code == 204
    assert not Passkey.objects.exists()


def test_nobody_can_remove_someone_elses_passkey(owner_with_passkey, make_user):
    other = make_user()
    theirs = Passkey.objects.create(user=other, credential_id=passkeys._b64(b"other"), public_key=b"k", name="Theirs")
    client = APIClient()
    sign_in(client, owner_with_passkey)
    client.post(reverse("auth-passkey-login"), {"credential": {"id": CRED}}, format="json")
    assert client.delete(reverse("auth-passkey", kwargs={"pk": theirs.pk})).status_code == 400
    assert Passkey.objects.filter(pk=theirs.pk).exists()


def test_the_reset_command_removes_all_passkeys_of_one_account(owner_with_passkey, make_user):
    from django.core.management import call_command

    other = make_user()
    Passkey.objects.create(user=other, credential_id=passkeys._b64(b"other"), public_key=b"k", name="Theirs")
    call_command("reset_passkeys", owner_with_passkey.email)
    assert not owner_with_passkey.passkeys.exists() and other.passkeys.exists()
