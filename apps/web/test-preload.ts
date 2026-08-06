import { mock } from "bun:test";

// Next's server-only marker intentionally throws outside the React server
// condition. Unit tests exercise server modules under Bun, so replace only the
// marker; production builds still resolve the real package.
mock.module("server-only", () => ({}));

// Server-route unit tests exercise unauthenticated boundaries without booting
// the database stack. Production has no Bun preload and still requires every
// deployment secret explicitly.
process.env.BAYOU_PUBLIC_URL ??= "http://127.0.0.1:3000";
process.env.BAYOU_AUTH_SECRET ??= "unit-test-auth-secret-at-least-32-bytes";
process.env.BAYOU_ADMIN_USERNAME ??= "admin";
process.env.BAYOU_ADMIN_PASSWORD ??= "unit-test-admin-password";
process.env.DATABASE_URL ??= "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/bayoudb";
