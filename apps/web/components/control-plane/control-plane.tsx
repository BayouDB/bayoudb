"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { ApiKeyPanel } from "./api-key-panel";
import { DataBrowser } from "./data-browser";
import { DefinitionPanel } from "./definition-panel";
import { DescriptorPanel } from "./descriptor-panel";
import { SamplingPanel } from "./sampling-panel";
import { SuggestionPanel } from "./suggestion-panel";
import {
	api,
	type Definition,
	type Descriptor,
	type IngestionKey,
} from "./types";
import { canAccessSampling } from "@/lib/ui/sampling-model";
import {
	definitionDraftFromSuggestion,
	descriptorDraftFromSuggestion,
	type DefinitionSuggestionDraft,
	type DescriptorSuggestionDraft,
	type SuggestionView,
} from "@/lib/ui/suggestion-model";

export function ControlPlane({
	initialDescriptors,
	initialDefinitions,
	initialKeys,
	ingestUrl,
	capabilities,
}: {
	initialDescriptors: Descriptor[];
	initialDefinitions: Definition[];
	initialKeys: IngestionKey[];
	ingestUrl: string;
	capabilities: readonly string[];
}) {
	const router = useRouter();
	const [descriptors, setDescriptors] = useState(initialDescriptors);
	const [definitions, setDefinitions] = useState(initialDefinitions);
	const [keys, setKeys] = useState(initialKeys);
	const [refreshError, setRefreshError] = useState<string | null>(null);
	const [sessionExpired, setSessionExpired] = useState(false);
	const [descriptorSuggestion, setDescriptorSuggestion] =
		useState<DescriptorSuggestionDraft | null>(null);
	const [definitionSuggestion, setDefinitionSuggestion] =
		useState<DefinitionSuggestionDraft | null>(null);
	const [descriptorEditorRevision, setDescriptorEditorRevision] = useState(0);
	const [definitionEditorRevision, setDefinitionEditorRevision] = useState(0);
	const [suggestionRefresh, setSuggestionRefresh] = useState(0);
	const sampleAccess = canAccessSampling(capabilities);
	const canReadSuggestions = capabilities.includes("suggestions:read");
	const canWriteSuggestions = capabilities.includes("suggestions:write");
	const canWriteAi = capabilities.includes("ai_settings:write");

	const load = useCallback(async (): Promise<boolean> => {
		try {
			const [descriptorResult, definitionResult, keyResult] = await Promise.all(
				[
					api<{ descriptors: Descriptor[] }>("/api/control/descriptors"),
					api<{ definitions: Definition[] }>("/api/control/definitions"),
					api<{ ingestionKeys: IngestionKey[] }>("/api/control/ingestion-keys"),
				],
			);
			setDescriptors(descriptorResult.descriptors);
			setDefinitions(definitionResult.definitions);
			setKeys(keyResult.ingestionKeys);
			setRefreshError(null);
			setSessionExpired(false);
			return true;
		} catch (error) {
			setRefreshError(
				error instanceof Error
					? error.message
					: "Could not refresh control-plane data.",
			);
			return false;
		}
	}, []);

	useEffect(() => {
		const expired = () => setSessionExpired(true);
		window.addEventListener("bayou:session-expired", expired);
		return () => window.removeEventListener("bayou:session-expired", expired);
	}, []);

	async function logout() {
		try {
			await api("/api/auth/logout", { method: "POST" });
		} finally {
			router.replace("/login");
			router.refresh();
		}
	}

	function openSuggestion(suggestion: SuggestionView) {
		const descriptorDraft = descriptorDraftFromSuggestion(suggestion);
		const definitionDraft = definitionDraftFromSuggestion(suggestion);
		if (descriptorDraft) {
			setDescriptorSuggestion(descriptorDraft);
			setDefinitionSuggestion(null);
			setDescriptorEditorRevision((value) => value + 1);
			setDefinitionEditorRevision((value) => value + 1);
			requestAnimationFrame(() =>
				document
					.querySelector("#descriptors .editor")
					?.scrollIntoView({ behavior: "smooth", block: "start" }),
			);
		} else if (definitionDraft) {
			setDefinitionSuggestion(definitionDraft);
			setDescriptorSuggestion(null);
			setDefinitionEditorRevision((value) => value + 1);
			setDescriptorEditorRevision((value) => value + 1);
			requestAnimationFrame(() =>
				document
					.querySelector("#definitions .editor")
					?.scrollIntoView({ behavior: "smooth", block: "start" }),
			);
		}
	}

	return (
		<div className="app-shell">
			<header className="topbar">
				<a className="brand" href="#top" aria-label="BayouDB control plane">
					<span>B</span>
					<strong>BayouDB</strong>
				</a>
				<nav aria-label="Control plane">
					<a href="#data">Data</a>
					<a href="#suggestions">Suggestions</a>
					<a href="#descriptors">Descriptors</a>
					<a href="#definitions">Definitions</a>
					<a href="#sampling">Sampling</a>
					<a href="#api-keys">API keys</a>
				</nav>
				<button className="secondary" onClick={() => void logout()}>
					Sign out
				</button>
			</header>
			<main id="top">
				<section className="hero">
					<p className="eyebrow">Control plane</p>
					<h1>Shape the stream.</h1>
					<p>
						Route unstructured events into stable, queryable metrics—without
						redeploying producers.
					</p>
					<div className="summary">
						<span>
							<strong>
								{descriptors.filter(({ enabled }) => enabled).length}
							</strong>{" "}
							active descriptors
						</span>
						<span>
							<strong>
								{
									definitions.filter(
										({ schedulingStatus }) => schedulingStatus === "scheduled",
									).length
								}
							</strong>{" "}
							scheduled definitions
						</span>
						<span>
							<strong>
								{keys.filter(({ revokedAt }) => !revokedAt).length}
							</strong>{" "}
							active keys
						</span>
					</div>
				</section>
				{refreshError ? (
					<div className="blocked-notice" role="status">
						<strong>
							{sessionExpired
								? "Session expired"
								: "Displayed data may be stale"}
						</strong>
						<span>
							{sessionExpired ? (
								<>
									Your draft remains open.{" "}
									<a href="/login" target="_blank" rel="noreferrer">
										Sign in in a new tab
									</a>
									, then retry.
								</>
							) : (
								<>
									The mutation may have succeeded, but refreshing the lists
									failed.
								</>
							)}{" "}
							<button
								type="button"
								className="secondary"
								onClick={() => void load()}
							>
								Retry refresh
							</button>
						</span>
					</div>
				) : null}
				{capabilities.includes("queries:read") ? (
					<div id="data">
						<DataBrowser
							key={definitions
								.map(
									({ id, metricId, granularitySeconds, schedulingStatus }) =>
										`${id}:${metricId}:${granularitySeconds}:${schedulingStatus}`,
								)
								.join(",")}
							definitions={definitions}
						/>
					</div>
				) : null}
				<div id="suggestions">
					<SuggestionPanel
						canRead={canReadSuggestions}
						canWrite={canWriteSuggestions}
						refreshToken={suggestionRefresh}
						onOpen={openSuggestion}
					/>
				</div>
				<div id="descriptors">
					<DescriptorPanel
						key={descriptorEditorRevision}
						descriptors={descriptors}
						canWriteSampling={sampleAccess.write}
						canReadSuggestions={canReadSuggestions}
						canWriteAi={canWriteAi}
						suggestionDraft={descriptorSuggestion}
						onChanged={load}
						onSuggestionChanged={() => {
							setDescriptorSuggestion(null);
							setSuggestionRefresh((value) => value + 1);
						}}
					/>
				</div>
				<div id="definitions">
					<DefinitionPanel
						key={definitionEditorRevision}
						definitions={definitions}
						descriptors={descriptors}
						canReadSamples={sampleAccess.descriptorSamples}
						suggestionDraft={definitionSuggestion}
						onChanged={load}
						onSuggestionChanged={() => {
							setDefinitionSuggestion(null);
							setSuggestionRefresh((value) => value + 1);
						}}
					/>
				</div>
				<div id="sampling">
					<SamplingPanel
						canRead={sampleAccess.unmatchedSamples}
						canWrite={sampleAccess.write}
						canReadSuggestions={canReadSuggestions}
						canWriteAi={canWriteAi}
					/>
				</div>
				<div id="api-keys">
					<ApiKeyPanel keys={keys} ingestUrl={ingestUrl} onChanged={load} />
				</div>
			</main>
			<footer>
				<span>BayouDB</span>
				<span>Single-tenant administrator control plane</span>
			</footer>
		</div>
	);
}
