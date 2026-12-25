<div align="center">
  <img src="firebase-app/public/icon.svg" width="84" height="84" alt="Study & Work Tracker Logo" />
  <h1>Study &amp; Work Tracker</h1>
  <p>A minimalist, 100% free spaced-repetition revision tracker for Cornell-method notebook QR codes linked to Google Docs — with 24/7 multi-account Google Tasks &amp; Calendar sync.</p>

  <p>
    <a href="https://study-tracker-e89f2.web.app"><strong>Open Live Web App</strong></a>
    &nbsp;&bull;&nbsp;
    <a href="https://github.com/mdmehrabahmedsaif/study-work-tracker/releases/latest"><strong>Download Android APK</strong></a>
  </p>
</div>

---

## Live Links

- **Web App (PWA):** https://study-tracker-e89f2.web.app
- **Android App (`.apk`):** [Latest GitHub Release](https://github.com/mdmehrabahmedsaif/study-work-tracker/releases/latest) (`StudyTracker.apk`)

---

## Features

- **Spaced-Repetition Cycle:** Default revision intervals of `1, 3, 7, 15, 30, 60, 120` days (customizable & capped before semester end).
- **24/7 Multi-Account Sync (100% Free):** Syncs seamlessly across multiple Gmail accounts via Google Apps Script every 1 minute — keeping Google Tasks and Google Calendar (`Study Revisions`) aligned even when browser tabs or phones are closed.
- **Auto-Healing Lists:** Automatically restores the `Study Revisions` Google Task list and Calendar if accidentally deleted, and deterministically prevents duplicate lists.
- **Safe Task Lifecycle:** Completing a task schedules the next revision (`<parentId>__c`) without auto-deleting completed tasks; deleting a task manually propagates deletion across all connected accounts.
- **Email/Password + Google Auth:** Supports both Google Sign-In and verified Email/Password accounts with a **4-step 6-digit email OTP password reset flow** (no reset link in email).
- **Minimal Vector UI:** Unified `Study & Work` branding and vector icon, light/dark mode, single `⋮` dropdown menu, and fast Stale-While-Revalidate PWA caching.
- **Hardened Security:**
  - Strict Firestore rules enforcing `email_verified == true`, immutable `ownerEmail`, owner-only `allowedEmails`, schema validation, and explicit deny-all on private collections (`password_resets/*`).
  - Hosting security headers: CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS, and `COOP`.
  - Locked-down Android WebView (`com.studytracker.app`) with origin-restricted `AndroidBridge`, debugging/geolocation/file-access disabled, and zero external dependencies (~28 KB APK).

---

## Project Structure

```text
.
├── firebase-app/
│   ├── firebase.json                     # Hosting config & security headers
│   ├── firestore.rules                   # Strict Firestore security rules
│   ├── public/                           # PWA frontend (v38)
│   │   ├── index.html
│   │   ├── styles.css
│   │   ├── app.js
│   │   ├── firebase-config.js
│   │   ├── sw.js
│   │   ├── manifest.json
│   │   └── icon.svg
│   └── bridge/                           # 24/7 Apps Script background sync
│       ├── appsscript.json
│       ├── secondary-appsscript.json
│       ├── BackgroundSync.example.gs     # Sanitized owner bridge template
│       └── SecondarySync.example.gs      # Sanitized secondary Gmail template
├── android-app/                          # Pure Android SDK WebView wrapper (~28 KB APK)
│   └── app/src/main/...
└── Code.gs, DriveSync.gs, ...            # Legacy Apps Script v1 files
```

> **Security Note:** Live Apps Script files containing private `BRIDGE_SECRET` values are excluded via `.gitignore`. Use `BackgroundSync.example.gs` and `SecondarySync.example.gs` as templates with your own secret and deployed Web App URL.

---

## Quick Setup (Self-Hosting)

1. **Firebase (Spark Plan — Free):**
   - Create a Firebase project with **Authentication** (Google & Email/Password), **Firestore**, and **Hosting**.
   - Update `firebase-app/.firebaserc` and `firebase-app/public/firebase-config.js`.
   - Deploy from `firebase-app/`:
     ```bash
     firebase deploy
     ```
2. **24/7 Background Sync Bridge (Google Apps Script — Free):**
   - **Owner Gmail:** Create a project on `script.google.com`, paste `firebase-app/bridge/appsscript.json` and a copy of `BackgroundSync.example.gs` with a strong random `BRIDGE_SECRET`. Run `setupBackgroundTrigger()` once and deploy as a Web App (`Execute as: Me`, `Who has access: Anyone`).
   - **Secondary Gmails:** Add each Gmail to `Settings -> Allowed Gmail Accounts` in the web app, paste `secondary-appsscript.json` and a copy of `SecondarySync.example.gs` with your owner Web App URL and matching `BRIDGE_SECRET`, and run `setupBackgroundTrigger()` once.
3. **Android App Build:**
   - Open `android-app/` in Android Studio or build with Gradle (`assembleRelease` / `assembleDebug`). Zero external dependencies required.
   - Install `StudyTracker.apk` directly on Android 7.0+ (`minSdk 24`, `targetSdk 35`).

---

## License

Public repository for personal productivity and educational use.
