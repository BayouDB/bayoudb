## Target

- `apps/web/components/control-plane/definition-panel.tsx` and `sampling-panel.tsx`: retained-sample presentation.
- `apps/grafana-datasource/src/editors.ts`, `datasource.ts`, and the query metadata route: visual Grafana query construction and metadata discovery.
- `apps/web/app/globals.css` plus the control-plane shell: application-wide visual system.

## Dependents (8)

- `apps/web/components/control-plane/control-plane.tsx`: mounts all affected control-plane panels.
- `apps/web/app/page.tsx`: server entry for the control plane.
- `apps/web/app/api/query/v1/metadata/route.ts`: authenticated Grafana metadata surface.
- `apps/web/lib/query/metadata.ts`: definition/version metadata resolution.
- `apps/grafana-datasource/src/module.ts`: registers the query editor.
- `apps/grafana-datasource/src/datasource.ts`: owns proxy access used by the editor.
- `apps/grafana-datasource/src/contract.ts`: builds proxy and aggregate-query requests.
- `apps/grafana-datasource/src/types.ts`: persisted dashboard query contract.

## Affected Stories

- Phase 5 P5-F/P5-G: retained-sample UI and acceptance.
- Phase 6 P6-E/P6-F/P6-H: query metadata, browser controls, and Grafana datasource.
- Phase 7 P7-H: recommendation preview still uses the shared authoring surface.

## Test Coverage

- `apps/web/app/api/query/v1/metadata/route.test.ts`: authentication, validation, and metadata response behavior.
- `apps/web/components/control-plane/definition-panel.test.tsx`: stored-sample selection and preview behavior.
- `apps/web/components/control-plane/suggestion-panel.test.tsx`: shared card/status styling remains structurally covered.
- `apps/grafana-datasource/tests/editors.test.ts`: query-editor controls.
- `apps/grafana-datasource/tests/datasource.test.ts`: proxy request and frame behavior.
- `apps/web/integration/browser/control-plane.spec.ts`: rendered control-plane journey.
- `apps/web/scripts/grafana-live.ts`: real Grafana provisioning and panel acceptance.
- Gap: visual quality and responsive behavior require browser inspection; unit tests cannot prove the theme.

## Risk: High

The change touches the global visual system, a persisted Grafana query model, and a shared authenticated metadata API; regressions can affect every control-plane screen or existing dashboards.

## Recommended action

Proceed with a clean additive metadata catalog, preserve the existing aggregate request contract and stored dashboard query shape, replace only manual Grafana query inputs, then verify focused tests, production builds, and the rendered UI in Chromium.
