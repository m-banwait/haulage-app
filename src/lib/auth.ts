import { betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { getPool } from "./db";

/**
 * Sign-in for office users (Better Auth). Locally: email + password, public sign-up disabled —
 * administrators add users from Settings → Users. On AWS the plan is Amazon Cognito via OpenID
 * Connect, mapped to local memberships through auth_user.external_subject.
 *
 * Created lazily so that building the app does not need a database connection.
 */
function createAuth() {
  const baseURL = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
  const trustedOrigins = Array.from(
    new Set([
      baseURL,
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      ...(process.env.EXTRA_TRUSTED_ORIGINS ?? "").split(",").filter(Boolean),
    ]),
  );
  return betterAuth({
    appName: "Haulage",
    baseURL,
    secret: process.env.BETTER_AUTH_SECRET,
    trustedOrigins,
    database: getPool(),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    user: {
      modelName: "auth_user",
      fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
    },
    session: {
      modelName: "auth_session",
      expiresIn: 60 * 60 * 12,
      updateAge: 60 * 60,
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        userId: "user_id",
      },
    },
    account: {
      modelName: "auth_account",
      fields: {
        accountId: "account_id",
        providerId: "provider_id",
        userId: "user_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    verification: {
      modelName: "auth_verification",
      fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
    },
    advanced: {
      useSecureCookies: baseURL.startsWith("https://"),
      cookiePrefix: "haulage",
    },
    plugins: [nextCookies()],
  });
}

type Auth = ReturnType<typeof createAuth>;

declare global {
  var __haulageAuth: Auth | undefined;
}

export function getAuth(): Auth {
  if (!globalThis.__haulageAuth) globalThis.__haulageAuth = createAuth();
  return globalThis.__haulageAuth;
}
