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

export const aiScopeKind = pgEnum("ai_scope_kind", ["unmatched", "descriptor"]);
export const suggestionKind = pgEnum("suggestion_kind", ["descriptor", "definition"]);
export const suggestionStatus = pgEnum("suggestion_status", ["suggested", "accepted", "dismissed"]);
export const recommendationJobStatus = pgEnum("recommendation_job_status", ["queued", "running", "succeeded", "failed"]);
export const recommendationTrigger = pgEnum("recommendation_trigger", ["descriptor_created", "consent_enabled", "periodic", "shape_drift"]);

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
  "sampling:write",
  "ai_settings:write",
  "suggestions:read",
  "suggestions:write",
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
export const roles = pgTable(
  "roles",
  {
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
    uniqueIndex("roles_name_lower_uidx").on(sql`lower(${table.name})`),
    uniqueIndex("roles_system_key_uidx")
      .on(table.systemKey)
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
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    selectors: jsonb("selectors").$type<DescriptorSelector[]>().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    samplingEnabled: boolean("sampling_enabled").notNull().default(false),
    samplingTtlHours: integer("sampling_ttl_hours").notNull().default(168),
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
    check("descriptors_revision_positive_check", sql`${table.revision} > 0`),
    check("descriptors_sampling_ttl_hours_check", sql`${table.samplingTtlHours} BETWEEN 1 AND 720`),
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
    singleton: boolean("singleton").primaryKey().default(true),
    enabled: boolean("enabled").notNull().default(false),
    ttlHours: integer("ttl_hours").notNull().default(24),
    revision: integer("revision").notNull().default(1),
    sampleScopeId: uuid("sample_scope_id").notNull().defaultRandom().unique(),
  },
  (table) => [
    check("unmatched_sampling_config_singleton_check", sql`${table.singleton}`),
    check("unmatched_sampling_config_ttl_hours_check", sql`${table.ttlHours} BETWEEN 1 AND 720`),
    check("unmatched_sampling_config_revision_positive_check", sql`${table.revision} > 0`),
  ],
);

/** Explicit, default-off permission to disclose retained payloads to AI providers. */
export const aiRecommendationSettings = pgTable(
  "ai_recommendation_settings",
  {
    scopeKey: text("scope_key").primaryKey(),
    scopeKind: aiScopeKind("scope_kind").notNull(),
    descriptorId: uuid("descriptor_id"),
    enabled: boolean("enabled").notNull().default(false),
    disclosureVersion: text("disclosure_version"),
    consentedAt: timestamp("consented_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "ai_recommendation_settings_descriptor_fk",
      columns: [table.descriptorId],
      foreignColumns: [descriptors.id],
    }).onDelete("restrict"),
    check("ai_recommendation_settings_scope_check", sql`(
      ${table.scopeKind} = 'unmatched' AND ${table.scopeKey} = 'unmatched' AND ${table.descriptorId} IS NULL
    ) OR (
      ${table.scopeKind} = 'descriptor' AND ${table.scopeKey} = ${table.descriptorId}::text AND ${table.descriptorId} IS NOT NULL
    )`),
    check("ai_recommendation_settings_consent_check", sql`NOT ${table.enabled} OR (${table.disclosureVersion} IS NOT NULL AND ${table.consentedAt} IS NOT NULL)`),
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
      .on(sql`lower(btrim(${table.name}))`)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("namespaces_one_default_key")
      .on(table.isDefault)
      .where(sql`${table.isDefault} AND ${table.deletedAt} IS NULL`),
  ],
);
export const roleNamespaces = pgTable(
  "role_namespaces",
  {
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
    id: uuid("id").primaryKey().defaultRandom(),
    definitionId: uuid("definition_id").notNull(),
    version: integer("version").notNull(),
    valueExpression: text("value_expression").notNull(),
    filterExpression: text("filter_expression"),
    valueType: metricValueType("value_type").notNull(),
    granularitySeconds: integer("granularity_seconds").notNull(),
    rowSourceKind: metricRowSourceKind("row_source_kind").notNull(),
    rowSourcePath: text("row_source_path"),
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
        (${table.rowSourceKind} = 'event' AND ${table.rowSourcePath} IS NULL)
        OR (
          ${table.rowSourceKind} = 'array'
          AND ${table.rowSourcePath} IS NOT NULL
          AND length(btrim(${table.rowSourcePath})) > 0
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

/** Immutable, human-reviewed recommendations. Proposal payloads are never engine config. */
export const suggestions = pgTable(
  "suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: suggestionKind("kind").notNull(),
    scopeKey: text("scope_key").notNull(),
    descriptorId: uuid("descriptor_id"),
    proposal: jsonb("proposal").$type<Record<string, unknown>>().notNull(),
    evidenceSampleIds: jsonb("evidence_sample_ids").$type<string[]>().notNull(),
    evidenceShapeHash: text("evidence_shape_hash").notNull(),
    fingerprint: text("fingerprint").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    promptVersion: text("prompt_version").notNull(),
    providerRequestId: text("provider_request_id"),
    status: suggestionStatus("status").notNull().default("suggested"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({ name: "suggestions_descriptor_fk", columns: [table.descriptorId], foreignColumns: [descriptors.id] }).onDelete("restrict"),
    unique("suggestions_scope_fingerprint_key").on(table.kind, table.scopeKey, table.fingerprint),
    check("suggestions_fingerprint_check", sql`${table.fingerprint} ~ '^[0-9a-f]{64}$'`),
    check("suggestions_shape_hash_check", sql`${table.evidenceShapeHash} ~ '^[0-9a-f]{64}$'`),
    check("suggestions_evidence_array_check", sql`jsonb_typeof(${table.evidenceSampleIds}) = 'array' AND jsonb_array_length(${table.evidenceSampleIds}) >= 1`),
    check("suggestions_scope_check", sql`(${table.kind} = 'descriptor' AND ${table.scopeKey} = 'unmatched' AND ${table.descriptorId} IS NULL) OR (${table.kind} = 'definition' AND ${table.scopeKey} = ${table.descriptorId}::text AND ${table.descriptorId} IS NOT NULL)`),
    check("suggestions_status_timestamps_check", sql`(${table.status} = 'suggested' AND ${table.acceptedAt} IS NULL AND ${table.dismissedAt} IS NULL) OR (${table.status} = 'accepted' AND ${table.acceptedAt} IS NOT NULL AND ${table.dismissedAt} IS NULL) OR (${table.status} = 'dismissed' AND ${table.dismissedAt} IS NOT NULL AND ${table.acceptedAt} IS NULL)`),
  ],
);

/** Durable queue. Claims use SKIP LOCKED and leases are recoverable after crashes. */
export const recommendationJobs = pgTable(
  "recommendation_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scopeKey: text("scope_key").notNull(),
    descriptorId: uuid("descriptor_id"),
    trigger: recommendationTrigger("trigger").notNull(),
    triggerKey: text("trigger_key").notNull().unique(),
    shapeHash: text("shape_hash"),
    status: recommendationJobStatus("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(4),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastErrorKind: text("last_error_kind"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({ name: "recommendation_jobs_descriptor_fk", columns: [table.descriptorId], foreignColumns: [descriptors.id] }).onDelete("restrict"),
    check("recommendation_jobs_attempts_check", sql`${table.attempts} >= 0 AND ${table.maxAttempts} BETWEEN 1 AND 10 AND ${table.attempts} <= ${table.maxAttempts}`),
    check("recommendation_jobs_scope_check", sql`(${table.scopeKey} = 'unmatched' AND ${table.descriptorId} IS NULL) OR (${table.scopeKey} = ${table.descriptorId}::text AND ${table.descriptorId} IS NOT NULL)`),
    check("recommendation_jobs_shape_hash_check", sql`${table.shapeHash} IS NULL OR ${table.shapeHash} ~ '^[0-9a-f]{64}$'`),
    index("recommendation_jobs_claim_idx").on(table.status, table.availableAt, table.leaseExpiresAt),
  ],
);

export const recommendationShapeState = pgTable(
  "recommendation_shape_state",
  {
    scopeKey: text("scope_key").primaryKey(),
    shapeHash: text("shape_hash").notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("recommendation_shape_state_hash_check", sql`${table.shapeHash} ~ '^[0-9a-f]{64}$'`)],
);

export const recommendationUsageDaily = pgTable(
  "recommendation_usage_daily",
  {
    dayUtc: text("day_utc").primaryKey(),
    calls: integer("calls").notNull().default(0),
    inputBytes: bigint("input_bytes", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("recommendation_usage_daily_day_check", sql`${table.dayUtc} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
    check("recommendation_usage_daily_nonnegative_check", sql`${table.calls} >= 0 AND ${table.inputBytes} >= 0`),
  ],
);

export const recommendationSchedule = pgTable(
  "recommendation_schedule",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    lastPeriodicAt: timestamp("last_periodic_at", { withTimezone: true }),
  },
  (table) => [check("recommendation_schedule_singleton_check", sql`${table.singleton}`)],
);

/** Scheduling association; both identities are stable across metric versions. */
export const metricDefinitionDescriptors = pgTable(
  "metric_definition_descriptors",
  {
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
