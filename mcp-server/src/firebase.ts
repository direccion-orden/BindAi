import admin from "firebase-admin";
import type { Auth } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import type { Storage } from "firebase-admin/storage";
import type { ServerConfig } from "./config.js";
import { logEvent } from "./logger.js";

export interface AuthorizedUserProfile {
  uid: string;
  email: string;
  companyId: string;
  role?: string;
}

export interface UserAuthorizer {
  verifyFirebaseIdToken(idToken: string): Promise<AuthorizedUserProfile>;
  revalidateUid(uid: string): Promise<AuthorizedUserProfile>;
}

export function initFirebaseAdmin(config: ServerConfig): {
  auth: Auth;
  db: Firestore;
  storage: Storage;
} {
  if (!admin.apps.length) {
    const bucketOption = config.firebaseStorageBucket
      ? { storageBucket: config.firebaseStorageBucket }
      : {};
    if (config.firebaseProjectId && config.firebaseClientEmail && config.firebasePrivateKey) {
      admin.initializeApp({
        credential: admin.credential.cert({
          projectId: config.firebaseProjectId,
          clientEmail: config.firebaseClientEmail,
          privateKey: config.firebasePrivateKey,
        }),
        ...bucketOption,
      });
      logEvent("INFO", "firebase_admin_initialized", {
        mode: "service_account",
        projectId: config.firebaseProjectId,
        storageBucket: config.firebaseStorageBucket || "default",
      });
    } else {
      admin.initializeApp({
        ...(config.firebaseProjectId ? { projectId: config.firebaseProjectId } : {}),
        ...bucketOption,
      });
      logEvent("INFO", "firebase_admin_initialized", {
        mode: "application_default_credentials",
        projectId: config.firebaseProjectId || "auto",
        storageBucket: config.firebaseStorageBucket || "default",
      });
    }
  }

  return {
    auth: admin.auth(),
    db: admin.firestore(),
    storage: admin.storage(),
  };
}

export function createFirebaseUserAuthorizer(
  auth: Auth,
  db: Firestore,
  config: ServerConfig
): UserAuthorizer {
  const validateEmailAndCompany = async (
    uid: string,
    email: string | undefined,
    emailVerified: boolean | undefined,
    disabled?: boolean
  ): Promise<AuthorizedUserProfile> => {
    if (disabled) {
      throw new Error("La cuenta de usuario está deshabilitada.");
    }
    if (!email || !emailVerified) {
      throw new Error("El correo electrónico de la cuenta debe estar verificado.");
    }
    const lowerEmail = email.trim().toLowerCase();
    const requiredSuffix = `@${config.allowedEmailDomain}`;
    if (!lowerEmail.endsWith(requiredSuffix)) {
      throw new Error(`Acceso restringido exclusivamente a cuentas ${requiredSuffix}.`);
    }

    const userSnap = await db.collection("users").doc(uid).get();
    if (!userSnap.exists) {
      throw new Error("Usuario no registrado en el ERP (users/{uid} inexistente).");
    }
    const userData = userSnap.data() || {};
    const companyId = typeof userData.companyId === "string" ? userData.companyId.trim() : "";
    if (!companyId) {
      throw new Error("El usuario no tiene una empresa (companyId) asignada en el ERP.");
    }
    if (userData.disabled === true || userData.active === false) {
      throw new Error("El perfil de usuario está inactivo en el ERP.");
    }
    if (config.allowedCompanyIds.length > 0 && !config.allowedCompanyIds.includes(companyId)) {
      throw new Error("La empresa del usuario no está habilitada para este conector MCP.");
    }

    return {
      uid,
      email: lowerEmail,
      companyId,
      role: typeof userData.role === "string" ? userData.role : undefined,
    };
  };

  return {
    async verifyFirebaseIdToken(idToken: string): Promise<AuthorizedUserProfile> {
      const decoded = await auth.verifyIdToken(idToken, true);
      return validateEmailAndCompany(decoded.uid, decoded.email, decoded.email_verified);
    },
    async revalidateUid(uid: string): Promise<AuthorizedUserProfile> {
      const userRecord = await auth.getUser(uid);
      return validateEmailAndCompany(
        userRecord.uid,
        userRecord.email,
        userRecord.emailVerified,
        userRecord.disabled
      );
    },
  };
}
