import type { DerivedCalculation } from "./metadata-types";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  integer,
  index,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type {
  DerivedFormulaNode,
  DerivedLabelMapping,
  DerivedOutputDimension,
  DerivedStoredFilter,
  DescriptorSelector,
  KeyBindingEntry,
  LabelDeclaration,
  ScopedLabelDeclaration,
} from "./metadata-types";

export const metricValueType = pgEnum("metric_value_type", [
  "numeric",
  "string",
]);
export const metricRowSourceKind = pgEnum("metric_row_source_kind", ["event", "array"]);

export const metricTimestampSource = pgEnum("metric_timestamp_source", [
  "wall_clock",
  "field",
]);

export const metricTimestampEncoding = pgEnum("metric_timestamp_encoding", [
  "epoch_seconds",
  "epoch_millis",
  "iso8601",
]);

export const metricTimestampFailurePolicy = pgEnum(
  "metric_timestamp_failure_policy",
  ["wall_clock_fallback", "reject_output"],
);

export const derivedMetricAggregation = pgEnum("derived_metric_aggregation", [
  "count",
  "min",
  "max",
  "sum",
  "avg",
  "first",
  "last",
  "variance",
  "stddev",
  "approx_distinct",
  "percentile",
]);
export const derivedMetricMissingPolicy = pgEnum("derived_metric_missing_policy", ["omit", "zero"]);
export const roleNamespaceScope = pgEnum("role_namespace_scope", ["all", "selected"]);
export const controlPermission = pgEnum("control_permission", [
  "descriptors:read",
  "descriptors:write",
  "definitions:read",
  "definitions:write",
  "namespaces:manage",
  "ingestion_keys:read",
  "ingestion_keys:write",
  "validation:write",
  "descriptor_samples:read",
  "unmatched_samples:read",
  "queries:read",
]);

/** Credential-keyed login lockout shared by every web replica. */
export const loginThrottle = pgTable(
  "login_throttle",
  {
    credentialHash: text("credential_hash").primaryKey(),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("loginThrottle_updatedAt_idx").on(table.updatedAt),
    check(
      "loginThrottle_credentialHash_check",
      sql`${table.credentialHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "loginThrottle_failedAttempts_nonnegative_check",
      sql`${table.failedAttempts} >= 0`,
    ),
  ],
);
export const user = pgTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").default(false).notNull(),
    image: text("image"),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    mustChangePassword: boolean("must_change_password").notNull().default(false),
    authorizationRevision: integer("authorization_revision").notNull().default(1),
    sessionGeneration: integer("session_generation").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("user_email_lower_uidx").on(sql`lower(${table.email})`),
    check("user_authorizationRevision_positive_check", sql`${table.authorizationRevision} > 0`),
    check("user_sessionGeneration_positive_check", sql`${table.sessionGeneration} > 0`),
  ],
);
/** Better Auth organizations are Bayou's tenant boundary. */
export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  metadata: text("metadata"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export const member = pgTable("member", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("member"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [unique("member_organization_user_key").on(table.organizationId, table.userId)]);
export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  status: text("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  inviterId: text("inviter_id").notNull().references(() => user.id, { onDelete: "cascade" }),
});

// Bayou invitations carry tenant-local role grants; Better Auth's invitation
// endpoints remain blocked. Secrets are returned once and only digests persist.
export const organizationInvites = pgTable("organization_invites", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: text("tenant_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  roleIds: uuid("role_ids").array().notNull(),
  createdBy: text("created_by").notNull().references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (table) => [index("organization_invites_tenant_idx").on(table.tenantId)]);

// A missing scope must fail an insert, never silently assign a shared tenant.
const tenantColumn = () => text("tenant_id").notNull()
  .default(sql`nullif(current_setting('bayou.tenant_id', true), '')`)
  .references(() => organization.id, { onDelete: "restrict" });

export const roles = pgTable(
  "roles",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    description: text("description"),
    systemKey: text("system_key"),
    permissions: controlPermission("permissions").array(),
    namespaceScope: roleNamespaceScope("namespace_scope").notNull().default("all"),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("roles_name_lower_uidx").on(table.tenantId, sql`lower(${table.name})`),
    uniqueIndex("roles_system_key_uidx")
      .on(table.tenantId, table.systemKey)
      .where(sql`${table.systemKey} IS NOT NULL`),
    index("roles_namespaceScope_idx").on(table.namespaceScope),
    check(
      "roles_name_format_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 63 AND ${table.name} = btrim(${table.name})`,
    ),
    check(
      "roles_description_length_check",
      sql`${table.description} IS NULL OR length(${table.description}) <= 255`,
    ),
    check(
      "roles_system_key_check",
      sql`${table.systemKey} IS NULL OR ${table.systemKey} = 'administrator'`,
    ),
    check("roles_revision_positive_check", sql`${table.revision} > 0`),
    check(
      "roles_permissions_check",
      sql`(
        ${table.systemKey} = 'administrator' AND ${table.permissions} IS NULL
      ) OR (
        ${table.systemKey} IS NULL
        AND ${table.permissions} IS NOT NULL
        AND cardinality(${table.permissions}) > 0
      )`,
    ),
    check(
      "roles_namespace_scope_check",
      sql`${table.namespaceScope} = 'all' OR (
        ${table.permissions} && ARRAY[
          'definitions:read',
          'definitions:write',
          'queries:read'
        ]::control_permission[]
      )`,
    ),
  ],
);
export const userRoles = pgTable(
  "user_roles",
  {
    tenantId: tenantColumn(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    roleId: uuid("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ name: "user_roles_pk", columns: [table.userId, table.roleId] }),
    index("userRoles_roleId_idx").on(table.roleId),
  ],
);

/** One row, locked by UPDATE whenever snapshot-bearing metadata changes. */
export const snapshotState = pgTable(
  "snapshot_state",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    snapshotVersion: bigint("snapshot_version", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
  },
  (table) => [
    check("snapshot_state_singleton_check", sql`${table.singleton}`),
    check(
      "snapshot_state_version_nonnegative_check",
      sql`${table.snapshotVersion} >= 0`,
    ),
  ],
);


export const session = pgTable(
  "session",
  {
    activeOrganizationId: text("active_organization_id").references(() => organization.id),
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    userSessionGeneration: integer("user_session_generation").notNull().default(1),
  },
  (table) => [
    index("session_userId_idx").on(table.userId),
    check(
      "session_userSessionGeneration_positive_check",
      sql`${table.userSessionGeneration} > 0`,
    ),
  ],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    issuer: text("issuer").notNull(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("account_userId_idx").on(table.userId),
    uniqueIndex("account_issuer_accountId_uidx").on(table.issuer, table.accountId),
  ],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const jwks = pgTable("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: timestamp("created_at").notNull(),
  expiresAt: timestamp("expires_at"),
  alg: text("alg"),
  crv: text("crv"),
});

export const oauthClient = pgTable(
  "oauth_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes").array(),
    userId: text("user_id").references(() => user.id),
    createdAt: timestamp("created_at"),
    updatedAt: timestamp("updated_at"),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean(
      "backchannel_logout_session_required",
    ),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
  },
  (table) => [index("oauthClient_userId_idx").on(table.userId)],
);

export const oauthResource = pgTable("oauth_resource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean(
    "dpop_bound_access_tokens_required",
  ).default(false),
  disabled: boolean("disabled").default(false),
  createdAt: timestamp("created_at"),
  updatedAt: timestamp("updated_at"),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

export const oauthClientResource = pgTable(
  "oauth_client_resource",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at"),
  },
  (table) => [
    index("oauthClientResource_clientId_idx").on(table.clientId),
    index("oauthClientResource_resourceId_idx").on(table.resourceId),
    uniqueIndex("oauthClientResource_clientId_resourceId_uidx").on(
      table.clientId,
      table.resourceId,
    ),
  ],
);

export const oauthRefreshToken = pgTable(
  "oauth_refresh_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId),
    sessionId: text("session_id"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at"),
    createdAt: timestamp("created_at"),
    revoked: timestamp("revoked"),
    rotatedAt: timestamp("rotated_at"),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at"),
    authTime: timestamp("auth_time"),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("oauthRefreshToken_clientId_idx").on(table.clientId),
    index("oauthRefreshToken_sessionId_idx").on(table.sessionId),
    index("oauthRefreshToken_userId_idx").on(table.userId),
    index("oauthRefreshToken_authorizationCodeId_idx").on(
      table.authorizationCodeId,
    ),
    index("oauthRefreshToken_userId_clientId_idx").on(table.userId, table.clientId),
    index("oauthRefreshToken_expiresAt_idx").on(table.expiresAt),
  ],
);

export const oauthAccessToken = pgTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    token: text("token").unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId),
    sessionId: text("session_id").references(() => session.id, {
      onDelete: "set null",
    }),
    userId: text("user_id").references(() => user.id),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id),
    expiresAt: timestamp("expires_at"),
    createdAt: timestamp("created_at"),
    revoked: timestamp("revoked"),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("oauthAccessToken_clientId_idx").on(table.clientId),
    index("oauthAccessToken_sessionId_idx").on(table.sessionId),
    index("oauthAccessToken_userId_idx").on(table.userId),
    index("oauthAccessToken_authorizationCodeId_idx").on(
      table.authorizationCodeId,
    ),
    index("oauthAccessToken_refreshId_idx").on(table.refreshId),
    index("oauthAccessToken_userId_clientId_idx").on(table.userId, table.clientId),
    index("oauthAccessToken_expiresAt_idx").on(table.expiresAt),
  ],
);

export const oauthConsent = pgTable(
  "oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId),
    userId: text("user_id").references(() => user.id),
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at"),
    updatedAt: timestamp("updated_at"),
  },
  (table) => [
    index("oauthConsent_clientId_idx").on(table.clientId),
    index("oauthConsent_userId_idx").on(table.userId),
    index("oauthConsent_userId_clientId_referenceId_idx").on(
      table.userId,
      table.clientId,
      table.referenceId,
    ),
  ],
);

export const oauthClientAssertion = pgTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
});

/** Hashed producer credentials. Plaintext keys are never persisted. */
export const ingestionApiKeys = pgTable(
  "ingestion_api_keys",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    sha256: text("sha256").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    check("ingestion_api_keys_name_nonempty_check", sql`length(btrim(${table.name})) > 0`),
    check("ingestion_api_keys_prefix_check", sql`${table.keyPrefix} ~ '^byu_[A-Za-z0-9_-]{8}$'`),
    check("ingestion_api_keys_sha256_check", sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/** Stable event identity used to schedule associated metric definitions. */
export const descriptors = pgTable(
  "descriptors",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    archiveRetentionHours: integer("archive_retention_hours"),
    selectors: jsonb("selectors").$type<DescriptorSelector[]>().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: integer("revision").notNull().default(1),
    // The descriptor owns the *default* timestamp policy for every metric
    // scheduled through it. Required and non-null: a descriptor that declined
    // to say would leave every inheriting metric unresolvable at snapshot
    // build, which is exactly the ambiguity this ownership removes.
    timestampSource: metricTimestampSource("timestamp_source")
      .notNull()
      .default("wall_clock"),
    timestampPath: text("timestamp_path"),
    timestampEncoding: metricTimestampEncoding("timestamp_encoding"),
    timestampFailurePolicy: metricTimestampFailurePolicy(
      "timestamp_failure_policy",
    ),
  },
  (table) => [
    check("descriptors_archive_retention_check", sql`${table.archiveRetentionHours} IN (1, 24, 168)`),
    check("descriptors_revision_positive_check", sql`${table.revision} > 0`),
    check("descriptors_name_nonempty_check", sql`length(btrim(${table.name})) > 0`),
    check(
      "descriptors_selectors_nonempty_array_check",
      sql`jsonb_typeof(${table.selectors}) = 'array' AND jsonb_array_length(${table.selectors}) > 0`,
    ),
    check(
      "descriptors_numeric_selectors_canonical_check",
      sql`descriptor_numeric_selectors_are_canonical(${table.selectors})`,
    ),
    check(
      "descriptors_timestamp_configuration_check",
      sql`(
        ${table.timestampSource} = 'wall_clock'
        AND ${table.timestampPath} IS NULL
        AND ${table.timestampEncoding} IS NULL
        AND ${table.timestampFailurePolicy} IS NULL
      ) OR (
        ${table.timestampSource} = 'field'
        AND length(btrim(${table.timestampPath})) > 0
        AND ${table.timestampEncoding} IS NOT NULL
        AND ${table.timestampFailurePolicy} IS NOT NULL
      )`,
    ),
  ],
);

/** Deployment-wide scope for accepted events that resolve no descriptor. */
export const unmatchedSamplingConfig = pgTable(
  "unmatched_sampling_config",
  {
    tenantId: tenantColumn().primaryKey(),
    singleton: boolean("singleton").notNull().default(true),
    sampleScopeId: uuid("sample_scope_id").notNull().defaultRandom().unique(),
  },
  (table) => [
    check("unmatched_sampling_config_singleton_check", sql`${table.singleton}`),
  ],
);

/**
 * A named scope for logical base and derived metric definitions. A namespace is
 * a control-plane grouping and the resource identity a future namespace-level
 * authorization check would name: it is deliberately *not* a tenant, a
 * descriptor property, a ClickHouse key, an engine-snapshot field, or part of
 * metric-version identity. Deletion is a soft delete so historical
 * soft-deleted definitions keep a valid foreign key.
 */
export const namespaces = pgTable(
  "namespaces",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    revision: integer("revision").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("namespaces_revision_positive_check", sql`${table.revision} > 0`),
    check(
      "namespaces_name_length_check",
      sql`length(btrim(${table.name})) BETWEEN 1 AND 63 AND ${table.name} = btrim(${table.name})`,
    ),
    // The seeded default is the one row callers resolve "default" through, so
    // it may never be the soft-deleted row a lookup would then miss.
    check("namespaces_default_live_check", sql`NOT ${table.isDefault} OR ${table.deletedAt} IS NULL`),
    // Collision semantics are PostgreSQL's, not the application's: a name is
    // taken when `lower(btrim(name))` already exists among live rows.
    uniqueIndex("namespaces_live_name_key")
      .on(table.tenantId, sql`lower(btrim(${table.name}))`)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("namespaces_one_default_key")
      .on(table.tenantId)
      .where(sql`${table.isDefault} AND ${table.deletedAt} IS NULL`),
  ],
);
export const roleNamespaces = pgTable(
  "role_namespaces",
  {
    tenantId: tenantColumn(),
    roleId: uuid("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict" }),
  },
  (table) => [
    primaryKey({
      name: "role_namespaces_pk",
      columns: [table.roleId, table.namespaceId],
    }),
    index("roleNamespaces_namespaceId_idx").on(table.namespaceId),
  ],
);

export const oauthSessionLineage = pgTable(
  "oauth_session_lineage",
  {
    membershipId: text("membership_id").notNull().references(() => member.id, { onDelete: "cascade" }),
    tenantId: text("tenant_id").notNull().references(() => organization.id),
    sessionId: text("session_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionGeneration: integer("session_generation").notNull().default(1),
    authenticatedAt: timestamp("authenticated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("oauthSessionLineage_userId_idx").on(table.userId),
    index("oauthSessionLineage_expiresAt_idx").on(table.expiresAt),
    check(
      "oauthSessionLineage_sessionGeneration_positive_check",
      sql`${table.sessionGeneration} > 0`,
    ),
    check(
      "oauthSessionLineage_expiry_check",
      sql`${table.expiresAt} > ${table.authenticatedAt}`,
    ),
  ],
);


/** Stable logical identity shown and deduplicated by the control plane. */
export const metricDefinitions = pgTable(
  "metric_definitions",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    description: text("description"),
    enabled: boolean("enabled").notNull().default(true),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revision: integer("revision").notNull().default(1),
  },
  (table) => [
    check("metric_definitions_revision_positive_check", sql`${table.revision} > 0`),
    check(
      "metric_definitions_name_format_check",
      sql`${table.name} = btrim(${table.name}) AND length(${table.name}) BETWEEN 1 AND 63 AND ${table.name} COLLATE "C" ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'`,
    ),
    // A live base name is unique within its namespace. Soft-deleting a
    // definition releases the name; a derived metric may reuse it.
    uniqueIndex("metric_definitions_namespace_live_name_key")
      .on(table.namespaceId, sql`lower(btrim(${table.name}))`)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

/**
 * Data-compatible series identity. `id` is the UUID written as `metric_id` to
 * ClickHouse; breaking edits create a new row instead of reusing it.
 */
export const metricDefinitionVersions = pgTable(
  "metric_definition_versions",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    definitionId: uuid("definition_id").notNull(),
    version: integer("version").notNull(),
    valueExpression: text("value_expression").notNull(),
    filterExpression: text("filter_expression"),
    valueType: metricValueType("value_type").notNull(),
    granularitySeconds: integer("granularity_seconds").notNull(),
    rowSourceKind: metricRowSourceKind("row_source_kind").notNull(),
    rowSourceExpression: text("row_source_expression"),
    labels: jsonb("labels")
      .$type<ScopedLabelDeclaration[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    // Nullable as one unit: all four null means "inherit the default of every
    // descriptor this definition is scheduled through". A non-null source is a
    // complete override. There is no separate inherit flag, so a reader has
    // exactly one place to look and cannot see a contradiction.
    timestampSource: metricTimestampSource("timestamp_source"),
    timestampPath: text("timestamp_path"),
    timestampEncoding: metricTimestampEncoding("timestamp_encoding"),
    timestampFailurePolicy: metricTimestampFailurePolicy(
      "timestamp_failure_policy",
    ),
    isCurrent: boolean("is_current").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "metric_versions_definition_fk",
      columns: [table.definitionId],
      foreignColumns: [metricDefinitions.id],
    }).onDelete("restrict"),
    check("metric_definition_versions_version_positive_check", sql`${table.version} > 0`),
    check(
      "metric_definition_versions_granularity_positive_check",
      sql`${table.granularitySeconds} > 0`,
    ),
    check(
      "metric_definition_versions_labels_array_check",
      sql`jsonb_typeof(${table.labels}) = 'array'`,
    ),
    check(
      "metric_definition_versions_row_source_configuration_check",
      sql`(
        (${table.rowSourceKind} = 'event' AND ${table.rowSourceExpression} IS NULL)
        OR (
          ${table.rowSourceKind} = 'array'
          AND ${table.rowSourceExpression} IS NOT NULL
          AND length(btrim(${table.rowSourceExpression})) > 0
        )
      )`,
    ),
    check(
      "metric_definition_versions_label_source_check",
      sql`metric_definition_labels_have_valid_sources(${table.labels}, ${table.rowSourceKind})`,
    ),
    check(
      "metric_definition_versions_timestamp_configuration_check",
      sql`(
        ${table.timestampSource} IS NULL
        AND ${table.timestampPath} IS NULL
        AND ${table.timestampEncoding} IS NULL
        AND ${table.timestampFailurePolicy} IS NULL
      ) OR (
        ${table.timestampSource} = 'wall_clock'
        AND ${table.timestampPath} IS NULL
        AND ${table.timestampEncoding} IS NULL
        AND ${table.timestampFailurePolicy} IS NULL
      ) OR (
        ${table.timestampSource} = 'field'
        AND length(btrim(${table.timestampPath})) > 0
        AND ${table.timestampEncoding} IS NOT NULL
        AND ${table.timestampFailurePolicy} IS NOT NULL
      )`,
    ),
    unique("metric_definition_versions_definition_version_key").on(
      table.definitionId,
      table.version,
    ),
    // Supports the composite foreign key a derived input uses to pin a source
    // version *and* prove the logical definition it claims actually owns it.
    // Without this pair a derived row could name a real version UUID beside an
    // unrelated definition UUID and read as a valid pin.
    unique("metric_definition_versions_id_definition_key").on(
      table.id,
      table.definitionId,
    ),
    uniqueIndex("metric_definition_versions_one_current_idx")
      .on(table.definitionId)
      .where(sql`${table.isCurrent}`),
  ],
);

/** Scheduling association; both identities are stable across metric versions. */
export const metricDefinitionDescriptors = pgTable(
  "metric_definition_descriptors",
  {
    tenantId: tenantColumn(),
    definitionId: uuid("definition_id").notNull(),
    descriptorId: uuid("descriptor_id").notNull(),
    /**
     * Which values on the descriptor's index this definition applies to, or SQL
     * NULL for every value. The row CHECK only proves "NULL or a non-empty
     * array": the load-bearing rule — a bound path must be a *key* selector of
     * this descriptor — needs `descriptors.selectors`, which a row constraint
     * cannot join against, so it lives in the application layer.
     */
    keyBinding: jsonb("key_binding").$type<KeyBindingEntry[]>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "metric_definition_descriptors_pk",
      columns: [table.definitionId, table.descriptorId],
    }),
    foreignKey({
      name: "metric_definition_descriptors_definition_fk",
      columns: [table.definitionId],
      foreignColumns: [metricDefinitions.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "metric_definition_descriptors_descriptor_fk",
      columns: [table.descriptorId],
      foreignColumns: [descriptors.id],
    }).onDelete("restrict"),
    check(
      "metric_definition_descriptors_key_binding_array_check",
      sql`${table.keyBinding} IS NULL OR (jsonb_typeof(${table.keyBinding}) = 'array' AND jsonb_array_length(${table.keyBinding}) >= 1)`,
    ),
  ],
);

/**
 * Stable logical identity of a derived metric. Derived metadata is *not*
 * engine snapshot state: nothing about a derived metric changes what the ingest
 * path extracts, so these tables deliberately never bump `snapshot_state`.
 */
export const derivedMetricDefinitions = pgTable(
  "derived_metric_definitions",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    description: text("description"),
    enabled: boolean("enabled").notNull().default(true),
    revision: integer("revision").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("derived_metric_definitions_revision_positive_check", sql`${table.revision} > 0`),
    check(
      "derived_metric_definitions_name_format_check",
      sql`${table.name} = btrim(${table.name}) AND length(${table.name}) BETWEEN 1 AND 63 AND ${table.name} COLLATE "C" ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'`,
    ),
    // A live derived name is unique within its namespace, independently of base
    // names: a base and a derived metric may legitimately share one name.
    uniqueIndex("derived_metric_definitions_namespace_live_name_key")
      .on(table.namespaceId, sql`lower(btrim(${table.name}))`)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

/**
 * One immutable published version. Every value-bearing edit mints a new row
 * rather than mutating this one, so a retained version always describes exactly
 * what a stored query result meant. Only `is_current` may change after insert.
 */
export const derivedMetricVersions = pgTable(
  "derived_metric_versions",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    definitionId: uuid("definition_id").notNull(),
    version: integer("version").notNull(),
    isCurrent: boolean("is_current").notNull().default(true),
    /**
     * The input whose rows drive the output. Its foreign key is composite and
     * DEFERRABLE (see migration 0012): composite so the driver provably belongs
     * to *this* version, deferred so one transaction can insert the version row
     * before the input rows it points at.
     */
    driverInputId: uuid("driver_input_id").notNull(),
    outputDimensions: jsonb("output_dimensions")
      .$type<DerivedOutputDimension[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    calculations: jsonb("calculations").$type<DerivedCalculation[]>().notNull().default(sql`'[]'::jsonb`),
    formulaAst: jsonb("formula_ast").$type<DerivedFormulaNode>().notNull(),
    outputUnit: text("output_unit"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "derived_metric_versions_definition_fk",
      columns: [table.definitionId],
      foreignColumns: [derivedMetricDefinitions.id],
    }).onDelete("restrict"),
    check("derived_metric_versions_version_positive_check", sql`${table.version} > 0`),
    check("derived_metric_versions_calculations_check", sql`jsonb_typeof(${table.calculations}) = 'array' AND jsonb_array_length(${table.calculations}) <= 8`),
    check(
      "derived_metric_versions_dimensions_shape_check",
      sql`jsonb_typeof(${table.outputDimensions}) = 'array' AND jsonb_array_length(${table.outputDimensions}) <= 32`,
    ),
    check(
      "derived_metric_versions_formula_object_check",
      sql`jsonb_typeof(${table.formulaAst}) = 'object'`,
    ),
    unique("derived_metric_versions_definition_version_key").on(table.definitionId, table.version),
    // Proves "at most one current". "At least one" needs a deferred constraint
    // trigger, because a mint legitimately has zero current rows mid-transaction.
    uniqueIndex("derived_metric_versions_one_current_idx")
      .on(table.definitionId)
      .where(sql`${table.isCurrent}`),
  ],
);

/**
 * One configured aggregate over one pinned base metric version. `slot` — not
 * array position — is the stable identity a formula and the driver reference,
 * so a draft may remove or reorder inputs without re-pointing the rest.
 */
export const derivedMetricInputs = pgTable(
  "derived_metric_inputs",
  {
    tenantId: tenantColumn(),
    id: uuid("id").primaryKey().defaultRandom(),
    derivedVersionId: uuid("derived_version_id").notNull(),
    slot: integer("slot").notNull(),
    alias: text("alias").notNull(),
    sourceDefinitionId: uuid("source_definition_id").notNull(),
    sourceMetricVersionId: uuid("source_metric_version_id").notNull(),
    aggregation: derivedMetricAggregation("aggregation").notNull(),
    percentileLevel: doublePrecision("percentile_level"),
    filters: jsonb("filters")
      .$type<DerivedStoredFilter[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    labelMappings: jsonb("label_mappings")
      .$type<DerivedLabelMapping[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    offsetSeconds: integer("offset_seconds").notNull().default(0),
    missingPolicy: derivedMetricMissingPolicy("missing_policy").notNull().default("omit"),
  },
  (table) => [
    foreignKey({
      name: "derived_metric_inputs_version_fk",
      columns: [table.derivedVersionId],
      foreignColumns: [derivedMetricVersions.id],
    }).onDelete("restrict"),
    // Composite on purpose: a pin must name a version UUID *and* the logical
    // definition that owns it, or a row could pin a real version beside an
    // unrelated definition and read as valid.
    foreignKey({
      name: "derived_metric_inputs_source_fk",
      columns: [table.sourceMetricVersionId, table.sourceDefinitionId],
      foreignColumns: [metricDefinitionVersions.id, metricDefinitionVersions.definitionId],
    }).onDelete("restrict"),
    check("derived_metric_inputs_offset_check", sql`${table.offsetSeconds} >= 0 AND ${table.offsetSeconds} <= 31622400`),
    check("derived_metric_inputs_slot_range_check", sql`${table.slot} >= 0 AND ${table.slot} <= 7`),
    check("derived_metric_inputs_alias_present_check", sql`length(btrim(${table.alias})) > 0`),
    check(
      "derived_metric_inputs_percentile_check",
      sql`(${table.aggregation} = 'percentile') = (${table.percentileLevel} IS NOT NULL)
        AND (
          ${table.percentileLevel} IS NULL
          OR (
            ${table.percentileLevel} > 0
            AND ${table.percentileLevel} < 1
            AND ${table.percentileLevel} = ${table.percentileLevel}
          )
        )`,
    ),
    check(
      "derived_metric_inputs_filters_array_check",
      sql`jsonb_typeof(${table.filters}) = 'array' AND jsonb_array_length(${table.filters}) <= 20`,
    ),
    check(
      "derived_metric_inputs_mappings_array_check",
      sql`jsonb_typeof(${table.labelMappings}) = 'array' AND jsonb_array_length(${table.labelMappings}) <= 32`,
    ),
    unique("derived_metric_inputs_version_slot_key").on(table.derivedVersionId, table.slot),
    // Case-sensitive by default, which is what an alias is: `Errors` and
    // `errors` are two readable names, not one.
    unique("derived_metric_inputs_version_alias_key").on(table.derivedVersionId, table.alias),
    // Referenced by the deferred composite driver foreign key on the version.
    unique("derived_metric_inputs_id_version_key").on(table.id, table.derivedVersionId),
  ],
);

/** A storage identity outlives credentials; destination changes require migration. */
export const storageConnections = pgTable("storage_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  host: text("host").notNull(),
  port: integer("port").notNull(),
  secure: boolean("secure").notNull(),
  database: text("database").notNull(),
  username: text("username").notNull(),
  encryptedPassword: text("encrypted_password").notNull(),
  revision: integer("revision").notNull().default(1),
  schemaVersion: integer("schema_version").notNull(),
}, (table) => [
  check("storage_connection_port_check", sql`${table.port} BETWEEN 1 AND 65535`),
  check("storage_connection_revision_check", sql`${table.revision} > 0 AND ${table.schemaVersion} > 0`),
]);
export const deploymentStorage = pgTable("deployment_storage", {
  singleton: boolean("singleton").primaryKey().default(true),
  connectionId: uuid("connection_id").notNull().references(() => storageConnections.id, { onDelete: "restrict" }),
}, (table) => [check("deployment_storage_singleton_check", sql`${table.singleton}`)]);

/** Machine query credentials are bound to exactly one organization. */
export const queryApiKeys = pgTable("query_api_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: tenantColumn(),
  name: text("name").notNull(),
  sha256: text("sha256").notNull().unique(),
  keyPrefix: text("key_prefix").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

/** Creation-only jobs. Runtime claims are privileged; tenant status reads use RLS. */
export const metricBackfills = pgTable("metric_backfills", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: tenantColumn(),
  definitionId: uuid("definition_id").notNull(),
  metricId: uuid("metric_id").notNull(),
  namespaceId: uuid("namespace_id").notNull(),
  snapshot: jsonb("snapshot").$type<import("../engine/snapshot").TenantSnapshot>().notNull(),
  storageConnectionId: uuid("storage_connection_id").notNull(),
  storageRevision: integer("storage_revision").notNull(),
  fromMs: bigint("from_ms", { mode: "number" }).notNull(),
  toMs: bigint("to_ms", { mode: "number" }).notNull(),
  status: text("status").notNull().default("queued"),
  claimToken: uuid("claim_token"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  scannedEvents: integer("scanned_events").notNull().default(0),
  committedRows: integer("committed_rows").notNull().default(0),
  errorCode: text("error_code"),
}, table => [
  unique("metric_backfills_metric_unique").on(table.tenantId, table.metricId),
  check("metric_backfills_status_check", sql`${table.status} IN ('queued','running','completed','failed','interrupted')`),
  check("metric_backfills_range_check", sql`${table.fromMs} < ${table.toMs}`),
  index("metric_backfills_status_index").on(table.status),
]);
