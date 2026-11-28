"""Passkeys: sign in with a fingerprint, face or screen lock instead of typing a code.

How it works for the person: they type their password as usual, then their phone or computer asks for their fingerprint or screen lock.
Nothing to install, no codes to copy. The private key never leaves their device; ServeFlow stores only the matching public key.

Rules
* Anyone who has registered at least one passkey must use one after their password. Everyone else signs in exactly as before.
* The password step does NOT create a session for such a person. It only opens a short window (5 minutes, 5 tries) in which a passkey
  can finish the sign-in. A password alone therefore never gives access to a protected account.
* The platform owner area and the Django admin additionally refuse any session that did not pass the passkey step (session_ok), so a
  session made some other way (for example the admin login form) cannot be used there.
* A passkey is tied to the site address it was registered on (settings.WEBAUTHN_RP_ID). Moving to a new domain means registering again.

The webauthn library is imported inside the small wrapper functions at the bottom, so tests replace those wrappers.
"""
import base64
import time

from django.conf import settings
from django.utils import timezone

from .models import Passkey

PENDING = "passkey_pending"      # session: {"user": id, "at": timestamp, "tries": n} while a passkey is awaited
CHALLENGE = "passkey_challenge"  # session: the one-time challenge, base64url
OK = "passkey_ok"                # session: this session passed the passkey step
PENDING_SECONDS = 300
MAX_TRIES = 5


class PasskeyError(Exception):
    """A passkey step failed. The message is safe to show to the person."""


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def has_passkeys(user) -> bool:
    return bool(user and user.is_authenticated and user.passkeys.exists())


def session_ok(request) -> bool:
    """True when the signed-in person has no passkey (nothing to prove) or this session passed the passkey step."""
    user = getattr(request, "user", None)
    return not has_passkeys(user) or bool(request.session.get(OK))


# ---------------------------------------------------------------- registering a device
def begin_registration(request):
    user = request.user
    existing = [_unb64(p.credential_id) for p in user.passkeys.all()]
    challenge, options = _registration_options(user, existing)
    request.session[CHALLENGE] = _b64(challenge)
    return options


def finish_registration(request, credential, name):
    challenge = request.session.pop(CHALLENGE, None)
    if not challenge:
        raise PasskeyError("That took too long. Please start again.")
    try:
        credential_id, public_key, sign_count = _verify_registration(credential, _unb64(challenge))
    except Exception as exc:  # noqa: BLE001 - any verification failure is "didn't work"
        raise PasskeyError("We couldn't add this device. Please try again.") from exc
    stored_id = _b64(credential_id)
    if Passkey.objects.filter(credential_id=stored_id).exists():
        raise PasskeyError("This device is already added.")
    return Passkey.objects.create(
        user=request.user, credential_id=stored_id, public_key=public_key, sign_count=sign_count,
        name=(name or "This device").strip()[:60] or "This device",
    )


# ---------------------------------------------------------------- signing in
def begin_authentication(request, user):
    ids = [_unb64(p.credential_id) for p in user.passkeys.all()]
    challenge, options = _authentication_options(ids)
    request.session[CHALLENGE] = _b64(challenge)
    return options


def finish_authentication(request, user, credential):
    challenge = request.session.pop(CHALLENGE, None)  # one try per challenge
    if not challenge or not isinstance(credential, dict):
        raise PasskeyError("That didn't work. Please sign in again.")
    passkey = user.passkeys.filter(credential_id=str(credential.get("id", ""))).first()
    if passkey is None:
        raise PasskeyError("That passkey isn't registered for this account.")
    try:
        new_count = _verify_authentication(credential, _unb64(challenge), bytes(passkey.public_key), passkey.sign_count)
    except Exception as exc:  # noqa: BLE001
        raise PasskeyError("That passkey didn't work. Please sign in again.") from exc
    passkey.sign_count = new_count
    passkey.last_used_at = timezone.now()
    passkey.save(update_fields=["sign_count", "last_used_at"])
    return passkey


def start_pending(request, user):
    """After the password is right: wait for the passkey. No session user is created."""
    request.session.cycle_key()
    request.session[PENDING] = {"user": user.pk, "at": time.time(), "tries": 0}
    return begin_authentication(request, user)


def pending_user(request, user_model):
    pending = request.session.get(PENDING)
    if not pending or time.time() - pending["at"] > PENDING_SECONDS:
        request.session.pop(PENDING, None)
        return None
    return user_model.objects.filter(pk=pending["user"], is_active=True).first()


def count_failure(request):
    pending = request.session.get(PENDING)
    if pending:
        pending["tries"] += 1
        if pending["tries"] >= MAX_TRIES:
            request.session.pop(PENDING, None)
        else:
            request.session[PENDING] = pending


# ---------------------------------------------------------------- the library (replaced in tests)
def _registration_options(user, existing_ids):
    import json

    from webauthn import generate_registration_options, options_to_json
    from webauthn.helpers.structs import (
        AuthenticatorSelectionCriteria, PublicKeyCredentialDescriptor, ResidentKeyRequirement, UserVerificationRequirement,
    )

    options = generate_registration_options(
        rp_id=settings.WEBAUTHN_RP_ID, rp_name=settings.WEBAUTHN_RP_NAME, user_id=str(user.pk).encode(), user_name=user.email,
        user_display_name=user.get_full_name() or user.email,
        exclude_credentials=[PublicKeyCredentialDescriptor(id=i) for i in existing_ids],
        authenticator_selection=AuthenticatorSelectionCriteria(
            resident_key=ResidentKeyRequirement.PREFERRED, user_verification=UserVerificationRequirement.REQUIRED),
    )
    return options.challenge, json.loads(options_to_json(options))


def _verify_registration(credential, challenge):
    from webauthn import verify_registration_response

    verified = verify_registration_response(
        credential=credential, expected_challenge=challenge, expected_rp_id=settings.WEBAUTHN_RP_ID,
        expected_origin=list(settings.WEBAUTHN_ORIGINS), require_user_verification=True,
    )
    return verified.credential_id, verified.credential_public_key, verified.sign_count


def _authentication_options(credential_ids):
    import json

    from webauthn import generate_authentication_options, options_to_json
    from webauthn.helpers.structs import PublicKeyCredentialDescriptor, UserVerificationRequirement

    options = generate_authentication_options(
        rp_id=settings.WEBAUTHN_RP_ID, allow_credentials=[PublicKeyCredentialDescriptor(id=i) for i in credential_ids],
        user_verification=UserVerificationRequirement.REQUIRED,
    )
    return options.challenge, json.loads(options_to_json(options))


def _verify_authentication(credential, challenge, public_key, sign_count):
    from webauthn import verify_authentication_response

    verified = verify_authentication_response(
        credential=credential, expected_challenge=challenge, expected_rp_id=settings.WEBAUTHN_RP_ID,
        expected_origin=list(settings.WEBAUTHN_ORIGINS), credential_public_key=public_key, credential_current_sign_count=sign_count,
        require_user_verification=True,
    )
    return verified.new_sign_count
