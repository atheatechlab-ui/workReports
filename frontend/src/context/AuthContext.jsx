import { useCallback, useEffect, useState } from "react";
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
} from "firebase/auth";
import {
  auth,
  googleProvider,
  isFirebaseConfigured,
  mapFirebaseAuthError,
} from "../config/firebase";
import { authApi, registerUnauthorizedHandler } from "../api/api";
import { AuthContext } from "../hooks/useAuth";

export function AuthProvider({ children }) {
  const [firebaseUser, setFirebaseUser] = useState(null);
  const [user, setUser] = useState(null);
  const [initializing, setInitializing] = useState(() =>
    Boolean(isFirebaseConfigured && auth)
  );
  const [authError, setAuthError] = useState(() =>
    isFirebaseConfigured && auth
      ? ""
      : "Firebase client configuration is missing. Check VITE_FIREBASE_* environment variables."
  );

  const clearAuthError = useCallback(() => setAuthError(""), []);

  const syncVerifiedUser = useCallback(async (fbUser, explicitName = "") => {
    if (!fbUser) {
      setUser(null);
      return null;
    }
    const profile = explicitName
      ? await authApi.syncProfile(explicitName)
      : await authApi.getMe();
    setUser(profile);
    return profile;
  }, []);

  const logout = useCallback(async () => {
    setAuthError("");
    if (auth) {
      await signOut(auth);
    }
    setFirebaseUser(null);
    setUser(null);
  }, []);

  useEffect(() => {
    const unregister = registerUnauthorizedHandler(async () => {
      if (auth?.currentUser) {
        await signOut(auth).catch(() => {});
      }
      setFirebaseUser(null);
      setUser(null);
      setAuthError("Your session expired. Please sign in again.");
    });
    return unregister;
  }, []);

  useEffect(() => {
    if (!isFirebaseConfigured || !auth) {
      return undefined;
    }

    let isMounted = true;
    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      if (!isMounted) return;
      setFirebaseUser(fbUser);

      if (!fbUser) {
        setUser(null);
        setInitializing(false);
        return;
      }

      setUser((prev) => (prev?.uid === fbUser.uid ? prev : null));

      try {
        const verified = await syncVerifiedUser(fbUser);
        if (!isMounted) return;
        setUser(verified);
        setAuthError("");
      } catch (err) {
        if (!isMounted) return;
        if (err?.status === 401 || err?.status === 403) {
          await signOut(auth).catch(() => {});
          setFirebaseUser(null);
          setUser(null);
          setAuthError("Your session could not be verified. Please sign in again.");
        } else {
          setAuthError(
            err?.message || "Unable to verify your account with the WorkReports server."
          );
          setUser(null);
        }
      } finally {
        if (isMounted) setInitializing(false);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [syncVerifiedUser]);

  const loginWithEmail = useCallback(
    async (email, password) => {
      if (!auth) throw new Error("Firebase authentication is not configured.");
      setAuthError("");
      try {
        const credential = await signInWithEmailAndPassword(
          auth,
          email.trim(),
          password
        );
        const verified = await syncVerifiedUser(credential.user);
        setFirebaseUser(credential.user);
        return verified;
      } catch (err) {
        const message = err?.code ? mapFirebaseAuthError(err) : err.message;
        setAuthError(message);
        throw new Error(message, { cause: err });
      }
    },
    [syncVerifiedUser]
  );

  const signupWithEmail = useCallback(
    async (name, email, password) => {
      if (!auth) throw new Error("Firebase authentication is not configured.");
      setAuthError("");
      const trimmedName = String(name || "").trim();
      try {
        const credential = await createUserWithEmailAndPassword(
          auth,
          email.trim(),
          password
        );
        if (trimmedName) {
          await updateProfile(credential.user, { displayName: trimmedName });
          await credential.user.getIdToken(true);
        }
        const verified = await syncVerifiedUser(credential.user, trimmedName);
        setFirebaseUser(credential.user);
        return verified;
      } catch (err) {
        const message = err?.code ? mapFirebaseAuthError(err) : err.message;
        setAuthError(message);
        throw new Error(message, { cause: err });
      }
    },
    [syncVerifiedUser]
  );

  const loginWithGoogle = useCallback(async () => {
    if (!auth || !googleProvider) {
      throw new Error("Google sign-in is not configured.");
    }
    setAuthError("");
    try {
      const credential = await signInWithPopup(auth, googleProvider);
      const verified = await syncVerifiedUser(credential.user);
      setFirebaseUser(credential.user);
      return verified;
    } catch (err) {
      const message = err?.code ? mapFirebaseAuthError(err) : err.message;
      setAuthError(message);
      throw new Error(message, { cause: err });
    }
  }, [syncVerifiedUser]);

  return (
    <AuthContext.Provider
      value={{
        user,
        firebaseUser,
        initializing,
        authError,
        clearAuthError,
        loginWithEmail,
        signupWithEmail,
        loginWithGoogle,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
