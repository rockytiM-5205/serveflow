"""Remove every passkey of one account, for example when its owner lost their phone.

    python manage.py reset_passkeys owner@example.com

After this the person signs in with their password alone and can register new passkeys.
"""
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError


class Command(BaseCommand):
    help = "Remove all passkeys of one account."

    def add_arguments(self, parser):
        parser.add_argument("email")

    def handle(self, *args, **options):
        user = get_user_model().objects.filter(email=options["email"].strip().lower()).first()
        if user is None:
            raise CommandError("No account has that email.")
        count, _ = user.passkeys.all().delete()
        self.stdout.write(self.style.SUCCESS(f"Removed {count} passkey(s) from {user.email}."))
