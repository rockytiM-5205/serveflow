<<<<<<< HEAD
# Passkey sign-in
Copy INTO existing folders (merge, never replace whole folders). Includes everything from the free-plan zip for the shared files (pages.js, base.py, urls.py).
Then: pip install -r backend/requirements/base.txt
      python manage.py makemigrations accounts   (review)  ->  python manage.py migrate
In Render add: DJANGO_WEBAUTHN_RP_ID (bare host, no https://) and DJANGO_WEBAUTHN_ORIGINS (full address).
Then sign in to the Owner Control Centre > Account & security > Passkeys > Add this device. See docs/passkeys.md.
=======
# Notification icon fix
Replace frontend/shared/assets/icons/badge-96.png only. No code change.
>>>>>>> 55fae91 (added and fixed some files)
