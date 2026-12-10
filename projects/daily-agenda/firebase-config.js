// Fill these in after creating the Firebase project (see SETUP.md).
// These values are public identifiers, not secrets: the Firestore security rules are what protect your data.
// Leave firebaseConfig as null to run without sync (checkmarks save in this browser only).

export const firebaseConfig = {
  apiKey: "AIzaSyBc-38Fl9ZZtnZ7yZTul8KYPSijqADXl_o",
  authDomain: "bradywebsite-fdb45.firebaseapp.com",
  projectId: "bradywebsite-fdb45",
  storageBucket: "bradywebsite-fdb45.firebasestorage.app",
  messagingSenderId: "732387108631",
  appId: "1:732387108631:web:cca019eff3e4ee4ed63952",
};

// Your Firebase user ID. The page shows it after you sign in the first time.
// Only this account sees editable checkboxes (the security rules enforce the same thing server-side).
export const OWNER_UID = "tzH8f0VRROT8mLOpDKfaMRP8dkN2";

// URL of the notification sender (Cloudflare Worker in /misc/notifier). null = notifications button hidden.
export const NOTIFY_URL = "https://study-plan-notifier.study-plan-notifier.workers.dev";
