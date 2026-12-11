// Firebase project for The Voice (the same one as the rest of the site). Public identifiers, not secrets:
// the Firestore and Storage security rules are what protect the data.
// Kept in The Voice's own folder so the Karaoke Club site doesn't need anything from Brady's other projects.
export const firebaseConfig = {
  apiKey: "AIzaSyBc-38Fl9ZZtnZ7yZTul8KYPSijqADXl_o",
  authDomain: "bradywebsite-fdb45.firebaseapp.com",
  projectId: "bradywebsite-fdb45",
  storageBucket: "bradywebsite-fdb45.firebasestorage.app",
  messagingSenderId: "732387108631",
  appId: "1:732387108631:web:cca019eff3e4ee4ed63952",
};

// Brady's Firebase user ID: the owner, who can always host.
export const OWNER_UID = "tzH8f0VRROT8mLOpDKfaMRP8dkN2";
