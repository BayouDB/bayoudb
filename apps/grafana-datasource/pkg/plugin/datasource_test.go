package plugin

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/data"
)

func newTestDatasource(t *testing.T, handler http.HandlerFunc) *Datasource {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	options, _ := json.Marshal(map[string]any{"apiUrl": server.URL, "excludeInProgress": true})
	instance, err := New(context.Background(), backend.DataSourceInstanceSettings{JSONData: options, DecryptedSecureJSONData: map[string]string{"queryKey": "byq_test-secret"}})
	if err != nil {
		t.Fatal(err)
	}
	d := instance.(*Datasource)
	t.Cleanup(d.Dispose)
	return d
}
func dataQuery(ref string) backend.DataQuery {
	return backend.DataQuery{RefID: ref, JSON: json.RawMessage(`{"refId":"stale","namespaceId":"ns","definitionId":"metric","aggregations":[{"kind":"sum"}]}`), TimeRange: backend.TimeRange{From: time.Unix(1767225600, 0), To: time.Unix(1767229200, 0)}}
}

const seriesJSON = `{"frames":[{"name":"sum v1 us","length":3,"fields":[{"name":"Time","type":"time","values":[1767225600000,1767225660000,1767225720000]},{"name":"sum","type":"number","values":[3,null,9],"labels":{"region":"us","bayou_measurement":"sum"},"config":{"displayName":"sum v1 us"}}]}]}`

func TestQueryUsesSecureKeyAndGrafanaRange(t *testing.T) {
	d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer byq_test-secret" || r.URL.Path != "/api/query/v1/grafana" || r.Method != "POST" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var body struct {
			Query struct {
				RefID string `json:"refId"`
			} `json:"query"`
			From    string `json:"from"`
			To      string `json:"to"`
			Exclude bool   `json:"excludeInProgress"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body.Query.RefID != "A" || body.From != "2026-01-01T00:00:00.000Z" || body.To != "2026-01-01T01:00:00.000Z" || !body.Exclude {
			t.Errorf("unexpected body: %+v", body)
		}
		_, _ = w.Write([]byte(seriesJSON))
	})
	result, err := d.QueryData(context.Background(), &backend.QueryDataRequest{Queries: []backend.DataQuery{dataQuery("A")}})
	if err != nil {
		t.Fatal(err)
	}
	response := result.Responses["A"]
	if response.Error != nil {
		t.Fatal(response.Error)
	}
	frame := response.Frames[0]
	if frame.Meta.TypeVersion.IsZero() || frame.Meta.Type != data.FrameTypeTimeSeriesMulti {
		t.Fatal("versioned timeseries-multi metadata is required")
	}
	if frame.RefID != "A" || frame.Fields[1].Labels["region"] != "us" || frame.Fields[1].Len() != 3 || frame.Fields[1].At(1).(*float64) != nil {
		t.Fatalf("unexpected frame: %+v", frame)
	}
	if frame.Fields[0].At(0).(time.Time).UnixMilli() != 1767225600000 {
		t.Fatal("wrong timestamp")
	}
	if frame.TimeSeriesSchema().Type.String() != "wide" {
		t.Fatalf("expected alert-compatible wide series: %+v", frame.TimeSeriesSchema())
	}
}
func TestRangeAndNoDataAndIndependentErrors(t *testing.T) {
	for _, content := range []string{`{"frames":[]}`, `{"frames":[{"name":"avg","length":1,"fields":[{"name":"avg","type":"number","values":[42],"labels":{"bayou_measurement":"avg"}}]}]}`} {
		t.Run(content, func(t *testing.T) {
			d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(content)) })
			invalid := dataQuery("B")
			invalid.JSON = json.RawMessage(`null`)
			result, _ := d.QueryData(context.Background(), &backend.QueryDataRequest{Queries: []backend.DataQuery{dataQuery("A"), invalid}})
			if result.Responses["A"].Error != nil || result.Responses["B"].Error == nil {
				t.Fatalf("errors not isolated: %+v", result)
			}
			if len(result.Responses["A"].Frames) > 0 && result.Responses["A"].Frames[0].Meta.Type != data.FrameTypeNumericMulti || len(result.Responses["A"].Frames) > 0 && result.Responses["A"].Frames[0].Meta.TypeVersion.IsZero() {
				t.Fatal("range result must declare numeric-multi version 0.1 for Grafana expressions")
			}
			if strings.Contains(content, `"frames":[]`) && len(result.Responses["A"].Frames) != 0 {
				t.Fatal("no data fabricated a frame")
			}
		})
	}
}
func TestFailuresRemainErrors(t *testing.T) {
	for _, content := range []string{`{}`, `{"frames":null}`, `{"frames":[{"length":1,"fields":[{"type":"number","values":[]}]}]}`, strings.Replace(seriesJSON, "1767225660000", "1767225600000", 1)} {
		d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(content)) })
		if _, err := d.query(context.Background(), dataQuery("A")); err == nil {
			t.Errorf("accepted invalid response %s", content)
		}
	}
	d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(401)
		_, _ = w.Write([]byte(`{"error":{"message":"Authentication required byq_test-secret"}}`))
	})
	_, err := d.query(context.Background(), dataQuery("A"))
	if err == nil || !strings.Contains(err.Error(), "401") || strings.Contains(err.Error(), "byq_test-secret") {
		t.Fatalf("unsafe error %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := d.query(ctx, dataQuery("A")); err == nil || strings.Contains(err.Error(), d.origin) {
		t.Fatalf("unsafe cancellation error %v", err)
	}
}
func TestRedirectNeverForwardsCredential(t *testing.T) {
	called := false
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called = true }))
	defer destination.Close()
	d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, destination.URL, 307) })
	if _, err := d.query(context.Background(), dataQuery("A")); err == nil || called {
		t.Fatal("redirect followed")
	}
}
func TestHealthAndSettings(t *testing.T) {
	d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/query/v1/metadata" || r.Header.Get("Authorization") == "" {
			t.Error("health not authenticated")
		}
		_, _ = w.Write([]byte(`{"namespaces":[]}`))
	})
	health, err := d.CheckHealth(context.Background(), &backend.CheckHealthRequest{})
	if err != nil || health.Status != backend.HealthStatusOk {
		t.Fatalf("health: %v %v", health, err)
	}
	for _, origin := range []string{"", "file:///etc/passwd", "https://user:password@example.com", "https://example.com/path", "https://example.com?key=secret"} {
		options, _ := json.Marshal(map[string]string{"apiUrl": origin})
		if _, err := New(context.Background(), backend.DataSourceInstanceSettings{JSONData: options, DecryptedSecureJSONData: map[string]string{"queryKey": "secret"}}); err == nil {
			t.Errorf("accepted origin %s", origin)
		}
	}
}

func TestResponseBudgetAndStructuredValidation(t *testing.T) {
	d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(strings.Repeat("x", maxResponseBytes+1)))
	})
	if _, err := d.query(context.Background(), dataQuery("A")); err == nil || !strings.Contains(err.Error(), "8 MiB") {
		t.Fatalf("response budget: %v", err)
	}
	invalid := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"error":{"message":"Request validation failed","fields":{"query":["dashboard variables are not supported"]}}}`))
	})
	if _, err := invalid.query(context.Background(), dataQuery("A")); err == nil || !strings.Contains(err.Error(), "dashboard variables are not supported") {
		t.Fatalf("missing field details: %v", err)
	}
	health, _ := invalid.CheckHealth(context.Background(), &backend.CheckHealthRequest{})
	if health.Status != backend.HealthStatusError {
		t.Fatal("failed authentication became healthy")
	}
}

func TestAnalysisUnitsAndEstimateMetadataSurviveBackendMapping(t *testing.T) {
	d := newTestDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"frames":[{"name":"Threshold","length":1,"fields":[{"name":"value","type":"number","values":[30],"config":{"unit":"s"},"labels":{"region":"us"}}],"meta":{"notices":[{"severity":"info","text":"Estimate"}],"custom":{"estimates":[{"error":2,"total":100}]}}}]}`))
	})
	frames, err := d.query(context.Background(), dataQuery("A"))
	if err != nil || len(frames) != 1 {
		t.Fatalf("analysis frame: %v %v", frames, err)
	}
	if frames[0].Fields[0].Config.Unit != "s" || len(frames[0].Meta.Notices) != 1 || frames[0].Meta.Notices[0].Text != "Estimate" || frames[0].Meta.Custom == nil {
		t.Fatalf("analysis metadata lost: %+v", frames[0])
	}
}
