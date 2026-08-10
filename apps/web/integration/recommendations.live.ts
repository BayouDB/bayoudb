import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { createLocalAccountIssuer } from "better-auth/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import {
  DEPLOYMENT_ADMIN_EMAIL,
  DEPLOYMENT_ADMIN_USER_ID,
  ENV_PASSWORD_SENTINEL,
  createBayouAuth,
} from "../lib/auth/better-auth";
import type { DatabaseTransaction } from "../lib/db/client";
import * as schema from "../lib/db/schema";
import { createDescriptorUsing } from "../lib/db/descriptors";
import { getDefaultNamespaceUsing } from "../lib/db/namespaces";
import { snapshotState, suggestions } from "../lib/db/schema";
import {
	persistSuggestionUsing,
	setAiConsentUsing,
	transitionSuggestionUsing,
} from "../lib/recommendations/persistence";
import {
	executeRecommendationScopeUsing,
	runOneRecommendationJobUsing,
} from "../lib/recommendations/runner";
import type { RecommendationProvider } from "../lib/recommendations/types";

const maintenanceUrl =
	process.env.BAYOU_TEST_POSTGRES_URL ??
	"postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";
const databaseName = `bayou_recommendations_${process.pid}_${Date.now().toString(36)}`;
const databaseUrl = new URL(maintenanceUrl);
databaseUrl.pathname = `/${databaseName}`;
const admin = postgres(maintenanceUrl, { max: 1 });
const sql = postgres(databaseUrl.toString(), { max: 4 });
const database = drizzle(sql, { schema });

async function applyMigrations() {
	const directory = path.resolve(
		import.meta.dir,
		"../../../migrations/postgres",
	);
	for (const file of (await readdir(directory))
		.filter((item) => item.endsWith(".sql"))
		.sort()) {
		const migration = await readFile(path.join(directory, file), "utf8");
		for (const statement of migration.split("--> statement-breakpoint"))
			if (statement.trim()) await sql.unsafe(statement);
	}
}

const evidence = [
	"00000000-0000-4000-8000-000000000001",
	"00000000-0000-4000-8000-000000000002",
];
async function descriptorSuggestion(name: string, path = "eventName") {
	return persistSuggestionUsing(database, {
		scopeKey: "unmatched",
		descriptorId: null,
		proposal: {
			kind: "descriptor",
			name,
			selectors: [{ path, expected: { type: "string", value: "login" } }],
		},
		evidenceSampleIds: evidence,
		evidenceShapeHash: "a".repeat(64),
		provider: "live-fake",
		model: "deterministic",
	});
}

let browserCookie = "";

beforeAll(async () => {
	await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
	await applyMigrations();
	process.env.DATABASE_URL = databaseUrl.toString();
	process.env.BAYOU_AUTH_SECRET =
		"recommendation-live-auth-secret-at-least-32-bytes";
	process.env.BAYOU_PUBLIC_URL = "http://localhost";
	process.env.BAYOU_ADMIN_USERNAME = "admin";
	process.env.BAYOU_ADMIN_PASSWORD = "recommendation-live-password";
	const [administrator] = await database
		.select({ id: schema.roles.id })
		.from(schema.roles)
		.where(eq(schema.roles.systemKey, "administrator"));
	if (!administrator) throw new Error("Administrator role is missing");
	await database.insert(schema.user).values({
		id: DEPLOYMENT_ADMIN_USER_ID,
		name: "Deployment administrator",
		email: DEPLOYMENT_ADMIN_EMAIL,
		emailVerified: false,
		disabledAt: null,
		mustChangePassword: false,
		authorizationRevision: 1,
		sessionGeneration: 1,
	});
	await database.insert(schema.account).values({
		id: randomUUID(),
		issuer: createLocalAccountIssuer("credential"),
		accountId: DEPLOYMENT_ADMIN_USER_ID,
		providerId: "credential",
		userId: DEPLOYMENT_ADMIN_USER_ID,
		password: ENV_PASSWORD_SENTINEL,
	});
	await database.insert(schema.userRoles).values({
		userId: DEPLOYMENT_ADMIN_USER_ID,
		roleId: administrator.id,
	});
	const bootstrapAuth = createBayouAuth({ database });
	const signIn = await bootstrapAuth.api.signInEmail({
		body: {
			email: DEPLOYMENT_ADMIN_EMAIL,
			password: "recommendation-live-password",
		},
		returnHeaders: true,
	});
	browserCookie = signIn.headers.getSetCookie()
		.map((cookie) => cookie.split(";", 1)[0])
		.join("; ");
});

afterAll(async () => {
	await sql.end();
	await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
	await admin.end();
});

function authoringRequest(body: Record<string, unknown>) {
	return new Request("http://localhost/api/control/descriptors", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: "http://localhost",
			cookie: browserCookie,
		},
		body: JSON.stringify(body),
	});
}

async function storageState() {
	const [{ snapshotVersion }] = await database.select().from(snapshotState);
	const descriptorCount = Number(
		(
			await sql<
				{ count: string }[]
			>`SELECT count(*)::text AS count FROM descriptors`
		)[0]!.count,
	);
	return { snapshotVersion, descriptorCount };
}

describe("live suggestion authoring and lifecycle guards", () => {
	test("spoofed semantics and terminal suggestions return 409 and roll back authoring", async () => {
		const { POST } = await import("../app/api/control/descriptors/route");
		const spoofed = await descriptorSuggestion("Suggested login");
		if (!spoofed) throw new Error("suggestion fixture was not inserted");
		const beforeSpoof = await storageState();
		const spoofResponse = await POST(
			await authoringRequest({
				suggestionId: spoofed.id,
				name: "Unrelated",
				selectors: [
					{
						path: "eventName",
						expected: { type: "string", value: "unrelated" },
					},
				],
				timestampSource: { kind: "wallClock" },
			}),
		);
		expect(spoofResponse.status).toBe(409);
		expect(await storageState()).toEqual(beforeSpoof);
		expect(
			(
				await database
					.select()
					.from(suggestions)
					.where(eq(suggestions.id, spoofed.id))
			)[0]?.status,
		).toBe("suggested");

		const terminal = await descriptorSuggestion("Terminal login", "kind");
		if (!terminal) throw new Error("terminal fixture was not inserted");
		await transitionSuggestionUsing(database, terminal.id, "dismissed");
		const beforeTerminal = await storageState();
		const terminalResponse = await POST(
			await authoringRequest({
				suggestionId: terminal.id,
				name: "Terminal login",
				selectors: [
					{ path: "kind", expected: { type: "string", value: "login" } },
				],
				timestampSource: { kind: "wallClock" },
			}),
		);
		expect(terminalResponse.status).toBe(409);
		expect(await storageState()).toEqual(beforeTerminal);
		expect(
			(
				await database
					.select()
					.from(suggestions)
					.where(eq(suggestions.id, terminal.id))
			)[0]?.status,
		).toBe("dismissed");
	});

	test("wrong authoring kind and definition target roll back every insert and snapshot bump", async () => {
		const descriptorA = await createDescriptorUsing(database, {
			name: "Target A",
			selectors: [{ path: "kind", expected: { type: "string", value: "a" } }],
			timestampSource: { kind: "wallClock" },
		});
		const descriptorB = await createDescriptorUsing(database, {
			name: "Target B",
			selectors: [{ path: "kind", expected: { type: "string", value: "b" } }],
			timestampSource: { kind: "wallClock" },
		});
		const { acceptSuggestionForAuthoringUsing } = await import(
			"../lib/recommendations/persistence"
		);
		const { createDefinitionAggregateUsing } = await import(
			"../lib/db/definition-commands"
		);

		const wrongKind = await descriptorSuggestion("Wrong kind", "source");
		if (!wrongKind) throw new Error("wrong-kind fixture was not inserted");
		const draft = {
			// `default` is the row the migration marked, never a written-down UUID.
			namespaceId: (await getDefaultNamespaceUsing(database)).id,
			name: "metric",
			enabled: false,
			descriptors: [{ descriptorId: descriptorB.value.descriptorId }],
			valueExpression: "duration",
			valueType: "numeric" as const,
			granularitySeconds: 30,
			rowSource: { kind: "event" as const },
			labels: [],
			timestampSource: { kind: "wallClock" as const },
		};
		const beforeKind = await storageState();
		await expect(
			createDefinitionAggregateUsing(
				database,
				draft,
				() => {},
				async (tx: DatabaseTransaction) => {
					await acceptSuggestionForAuthoringUsing(
						tx,
						wrongKind.id,
						{
							kind: "definition",
							name: "metric",
							valuePath: "duration",
							valueType: "numeric",
							labels: [],
						},
						draft.descriptors,
					);
				},
			),
		).rejects.toThrow("authoring kind");
		expect(await storageState()).toEqual(beforeKind);

		const targeted = await persistSuggestionUsing(database, {
			scopeKey: descriptorA.value.descriptorId,
			descriptorId: descriptorA.value.descriptorId,
			proposal: {
				kind: "definition",
				name: "metric",
				valuePath: "duration",
				valueType: "numeric",
				labels: [],
			},
			evidenceSampleIds: evidence,
			evidenceShapeHash: "b".repeat(64),
			provider: "live-fake",
			model: "deterministic",
		});
		if (!targeted) throw new Error("target fixture was not inserted");
		const beforeTarget = await storageState();
		await expect(
			createDefinitionAggregateUsing(
				database,
				draft,
				() => {},
				async (tx: DatabaseTransaction) => {
					await acceptSuggestionForAuthoringUsing(
						tx,
						targeted.id,
						targeted.proposal as never,
						draft.descriptors,
					);
				},
			),
		).rejects.toThrow("authoring target");
		expect(await storageState()).toEqual(beforeTarget);
		expect(
			(
				await database
					.select()
					.from(suggestions)
					.where(eq(suggestions.id, targeted.id))
			)[0]?.status,
		).toBe("suggested");
	});

	test("fenced-out dispatch consumes no provider budget and successful egress consumes one reservation", async () => {
		await sql`UPDATE unmatched_sampling_config SET enabled = true`;
		await setAiConsentUsing(database, { scopeKey: "unmatched", enabled: true });
		let providerCalls = 0;
		const provider: RecommendationProvider = {
			async generate() {
				providerCalls += 1;
				return { proposals: [], provider: "live-fake", model: "deterministic" };
			},
		};
		const corpus = async () => ({
			scopeKey: "unmatched",
			availableCount: 2,
			shapeHash: "c".repeat(64),
			samples: [1, 2].map((index) => ({
				sampleId: evidence[index - 1]!,
				sampledAt: "2027-01-01T00:00:00.000Z",
				payloadText: '{"kind":"login"}',
				value: { kind: "login" },
				shapeHash: "d".repeat(64),
			})),
		});
		await expect(
			executeRecommendationScopeUsing(
				database,
				provider,
				corpus,
				"unmatched",
				new AbortController().signal,
				async () => false,
			),
		).rejects.toThrow("recommendation_job_lease_lost");
		expect(providerCalls).toBe(0);
		expect(
			Number(
				(
					await sql<
						{ count: string }[]
					>`SELECT count(*)::text AS count FROM recommendation_usage_daily`
				)[0]!.count,
			),
		).toBe(0);

		await executeRecommendationScopeUsing(
			database,
			provider,
			corpus,
			"unmatched",
			new AbortController().signal,
		);
		expect(providerCalls).toBe(1);
		expect(
			(
				await sql<
					{ calls: number }[]
				>`SELECT calls FROM recommendation_usage_daily`
			)[0]?.calls,
		).toBe(1);
	});

	test("durable budget reservations do not hold the singleton row lock across provider calls", async () => {
		process.env.BAYOU_AI_DAILY_CALL_LIMIT = "100";
		const first = await createDescriptorUsing(database, {
			name: "Concurrent A",
			selectors: [{ path: "kind", expected: { type: "string", value: "a" } }],
			timestampSource: { kind: "wallClock" },
		});
		const second = await createDescriptorUsing(database, {
			name: "Concurrent B",
			selectors: [{ path: "kind", expected: { type: "string", value: "b" } }],
			timestampSource: { kind: "wallClock" },
		});
		await sql`UPDATE descriptors SET sampling_enabled = true WHERE id IN (${first.value.descriptorId}::uuid, ${second.value.descriptorId}::uuid)`;
		await setAiConsentUsing(database, {
			scopeKey: first.value.descriptorId,
			enabled: true,
		});
		await setAiConsentUsing(database, {
			scopeKey: second.value.descriptorId,
			enabled: true,
		});
		const corpus = async (
			_kind: "descriptor" | "unmatched",
			_sampleScopeId: string,
			scopeKey: string,
		) => ({
			scopeKey,
			availableCount: 2,
			shapeHash: "1".repeat(64),
			samples: [1, 2].map((index) => ({
				sampleId: evidence[index - 1]!,
				sampledAt: "2027-01-01T00:00:00.000Z",
				payloadText: '{"duration":1}',
				value: { duration: 1 },
				shapeHash: "2".repeat(64),
			})),
		});
		let active = 0;
		let maximumActive = 0;
		const releases: Array<() => void> = [];
		const provider: RecommendationProvider = {
			async generate() {
				active += 1;
				maximumActive = Math.max(maximumActive, active);
				await new Promise<void>((resolve) => releases.push(resolve));
				active -= 1;
				return { proposals: [], provider: "live-fake", model: "deterministic" };
			},
		};
		const before = Number(
			(
				await sql<
					{ calls: number }[]
				>`SELECT calls FROM recommendation_usage_daily`
			)[0]?.calls ?? 0,
		);
		const running = Promise.all([
			executeRecommendationScopeUsing(
				database,
				provider,
				corpus,
				first.value.descriptorId,
				new AbortController().signal,
			),
			executeRecommendationScopeUsing(
				database,
				provider,
				corpus,
				second.value.descriptorId,
				new AbortController().signal,
			),
		]);
		const deadline = Date.now() + 5_000;
		while (releases.length < 2 && Date.now() < deadline) await Bun.sleep(10);
		expect(releases).toHaveLength(2);
		expect(maximumActive).toBe(2);
		releases.forEach((release) => release());
		await running;
		expect(
			Number(
				(
					await sql<
						{ calls: number }[]
					>`SELECT calls FROM recommendation_usage_daily`
				)[0]?.calls,
			),
		).toBe(before + 2);
		delete process.env.BAYOU_AI_DAILY_CALL_LIMIT;
	});

	test("durable retry classes reserve every actual provider request exactly once", async () => {
		await sql`DELETE FROM recommendation_jobs`;
		process.env.BAYOU_AI_DAILY_CALL_LIMIT = "100";
		const corpus = async () => ({
			scopeKey: "unmatched",
			availableCount: 2,
			shapeHash: "e".repeat(64),
			samples: [1, 2].map((index) => ({
				sampleId: evidence[index - 1]!,
				sampledAt: "2027-01-01T00:00:00.000Z",
				payloadText: '{"kind":"login"}',
				value: { kind: "login" },
				shapeHash: "f".repeat(64),
			})),
		});
		const usage = async () =>
			Number(
				(
					await sql<
						{ calls: number }[]
					>`SELECT calls FROM recommendation_usage_daily`
				)[0]?.calls ?? 0,
			);
		const insertJob = async (key: string) => {
			const [row] = await sql<
				{ id: string }[]
			>`INSERT INTO recommendation_jobs (scope_key, trigger, trigger_key, available_at) VALUES ('unmatched', 'periodic', ${key}, now() - interval '1 second') RETURNING id::text`;
			return row!.id;
		};

		for (const kind of [
			"recommendation_provider_timeout",
			"recommendation_provider_rate_limited",
			"recommendation_provider_unavailable",
		]) {
			const before = await usage();
			const id = await insertJob(`retry:${kind}`);
			let requests = 0;
			const provider: RecommendationProvider = {
				async generate() {
					requests += 1;
					throw new Error(kind);
				},
			};
			expect(
				await runOneRecommendationJobUsing(
					database,
					provider,
					corpus,
					`owner:${kind}:1`,
				),
			).toBeTrue();
			await sql`UPDATE recommendation_jobs SET available_at = now() - interval '1 second' WHERE id = ${id}::uuid`;
			expect(
				await runOneRecommendationJobUsing(
					database,
					provider,
					corpus,
					`owner:${kind}:2`,
				),
			).toBeTrue();
			const [job] = await sql<
				{ status: string; attempts: number }[]
			>`SELECT status, attempts FROM recommendation_jobs WHERE id = ${id}::uuid`;
			expect(job).toMatchObject({ status: "failed", attempts: 2 });
			expect(requests).toBe(2);
			expect(await usage()).toBe(before + 2);
		}

		const permanentBefore = await usage();
		const permanentId = await insertJob("permanent");
		let permanentRequests = 0;
		await runOneRecommendationJobUsing(
			database,
			{
				async generate() {
					permanentRequests += 1;
					throw new Error("recommendation_provider_failure");
				},
			},
			corpus,
			"owner:permanent",
		);
		expect(
			(
				await sql<
					{ status: string; attempts: number }[]
				>`SELECT status, attempts FROM recommendation_jobs WHERE id = ${permanentId}::uuid`
			)[0],
		).toMatchObject({ status: "failed", attempts: 1 });
		expect(permanentRequests).toBe(1);
		expect(await usage()).toBe(permanentBefore + 1);

		const unconfiguredBefore = await usage();
		const unconfiguredId = await insertJob("unconfigured");
		await runOneRecommendationJobUsing(
			database,
			{
				assertConfigured() {
					throw new Error("recommendation_provider_unconfigured");
				},
				async generate() {
					throw new Error("must_not_dispatch");
				},
			},
			corpus,
			"owner:unconfigured",
		);
		expect(
			(
				await sql<
					{ status: string }[]
				>`SELECT status FROM recommendation_jobs WHERE id = ${unconfiguredId}::uuid`
			)[0]?.status,
		).toBe("failed");
		expect(await usage()).toBe(unconfiguredBefore);

		const budgetBefore = await usage();
		process.env.BAYOU_AI_DAILY_CALL_LIMIT = String(budgetBefore);
		const budgetId = await insertJob("budget");
		let budgetRequests = 0;
		await runOneRecommendationJobUsing(
			database,
			{
				async generate() {
					budgetRequests += 1;
					return { proposals: [], provider: "fake", model: "fake" };
				},
			},
			corpus,
			"owner:budget",
		);
		expect(
			(
				await sql<
					{ status: string }[]
				>`SELECT status FROM recommendation_jobs WHERE id = ${budgetId}::uuid`
			)[0]?.status,
		).toBe("failed");
		expect(budgetRequests).toBe(0);
		expect(await usage()).toBe(budgetBefore);
		delete process.env.BAYOU_AI_DAILY_CALL_LIMIT;
	});

	test("database trigger rejects proposal mutation and terminal reopening", async () => {
		const item = await descriptorSuggestion("Trigger guard", "triggerKind");
		if (!item) throw new Error("trigger fixture was not inserted");
		let immutableError: unknown;
		try {
			await database
				.update(suggestions)
				.set({ provider: "mutated" })
				.where(eq(suggestions.id, item.id));
		} catch (error) {
			immutableError = error;
		}
		expect(immutableError).toBeDefined();
		await transitionSuggestionUsing(database, item.id, "dismissed");
		let reopenError: unknown;
		try {
			await database
				.update(suggestions)
				.set({ status: "suggested", dismissedAt: null })
				.where(eq(suggestions.id, item.id));
		} catch (error) {
			reopenError = error;
		}
		expect(reopenError).toBeDefined();
		expect(
			(
				await database
					.select()
					.from(suggestions)
					.where(eq(suggestions.id, item.id))
			)[0],
		).toMatchObject({ provider: "live-fake", status: "dismissed" });
	});
});
