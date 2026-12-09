package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"math"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/data"
	"hegel.dev/go/hegel"
)

type queryRoundTripper func(*http.Request) (*http.Response, error)

func (f queryRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func queryReply(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}
}

func fixedQueryResponse(body string) *Datasource {
	return &Datasource{origin: "https://bayou.example", key: "byq_test-key", client: &http.Client{
		Transport: queryRoundTripper(func(_ *http.Request) (*http.Response, error) { return queryReply(200, body), nil }),
	}}
}

func propertyJSON(ht *hegel.T, value any) []byte {
	ht.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		ht.Fatalf("encode fixture: %v", err)
	}
	return body
}

func TestQueryMapsWireSeriesAndRangeFrames(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		text := hegel.Text().MaxSize(20)
		ref := hegel.Draw(ht, text.MinSize(1))
		name := hegel.Draw(ht, text)
		fieldName := hegel.Draw(ht, text)
		display := hegel.Draw(ht, text)
		unit := hegel.Draw(ht, text)
		notice := hegel.Draw(ht, text)
		labels := hegel.Draw(ht, hegel.Maps(text, text).MaxSize(5))
		values := hegel.Draw(ht, hegel.Lists(hegel.Optional(hegel.Floats[float64]().AllowInfinity(false).AllowNaN(false))).MinSize(1).MaxSize(15))
		rangeStat := hegel.Draw(ht, hegel.Booleans())
		var millis []int64
		var fields []any
		wantType := data.FrameTypeNumericMulti
		if rangeStat {
			ht.Event("range stat")
			// Range stats carry a single present numeric measurement.
			value := hegel.Draw(ht, hegel.Floats[float64]().AllowInfinity(false).AllowNaN(false))
			values = []*float64{&value}
		} else {
			ht.Event("time series")
			wantType = data.FrameTypeTimeSeriesMulti
			start := hegel.Draw(ht, hegel.Integers[int64](math.MinInt64, math.MaxInt64-15*16))
			steps := hegel.Draw(ht, hegel.Integers[int64](1, 16))
			// Include both adjacent milliseconds and entries spanning the signed range.
			millis = make([]int64, len(values))
			for i := range millis {
				millis[i] = start + int64(i)*steps
			}
			if len(millis) > 1 && steps > 1 {
				millis[len(millis)-1] = math.MaxInt64
			}
			fields = append(fields, map[string]any{"name": "Time", "type": "time", "values": millis})
		}
		fields = append(fields, map[string]any{"name": fieldName, "type": "number", "values": values,
			"labels": labels, "config": map[string]string{"displayName": display, "unit": unit}})
		custom := map[string]any{"estimate": map[string]any{"bucket": name, "error": 2.0, "total": 10.0}}
		wire := map[string]any{"name": name, "refId": "wire-not-authoritative", "length": len(values), "fields": fields,
			"meta": map[string]any{"type": "table", "notices": []map[string]string{{"severity": "info", "text": notice}}, "custom": custom}}
		d := fixedQueryResponse(string(propertyJSON(ht, map[string]any{"frames": []any{wire}})))
		frames, err := d.query(context.Background(), dataQuery(ref))
		if err != nil || len(frames) != 1 {
			ht.Fatalf("expected one %s frame, got %v, %v", wantType, frames, err)
		}
		frame := frames[0]
		if frame.Name != name || frame.RefID != ref || len(frame.Fields) != len(fields) || frame.Rows() != len(values) {
			ht.Fatalf("wrong frame identity or shape: %+v", frame)
		}
		if frame.Meta == nil || frame.Meta.Type != wantType || frame.Meta.TypeVersion != (data.FrameTypeVersion{0, 1}) ||
			len(frame.Meta.Notices) != 1 || frame.Meta.Notices[0].Text != notice || frame.Meta.Notices[0].Severity != data.NoticeSeverityInfo || !reflect.DeepEqual(frame.Meta.Custom, custom) {
			ht.Fatalf("wrong versioned metadata: %+v", frame.Meta)
		}
		if !rangeStat {
			times := frame.Fields[0]
			if times.Name != "Time" || times.Type() != data.FieldTypeTime || frame.TimeSeriesSchema().Type != data.TimeSeriesTypeWide {
				ht.Fatalf("expected a wide series with typed timestamps: %+v", frame.TimeSeriesSchema())
			}
			for i, want := range millis {
				got := times.At(i).(time.Time)
				if got.UnixMilli() != want || (i > 0 && !times.At(i-1).(time.Time).Before(got)) {
					ht.Fatalf("timestamp %d: got %v, want strictly increasing %d ms", i, got, want)
				}
			}
		}
		numbers := frame.Fields[len(frame.Fields)-1]
		if numbers.Name != fieldName || numbers.Type() != data.FieldTypeNullableFloat64 || !maps.Equal(numbers.Labels, labels) ||
			numbers.Config == nil || numbers.Config.DisplayName != display || numbers.Config.Unit != unit {
			ht.Fatalf("wrong numeric field identity: %+v", numbers)
		}
		for i, want := range values {
			got := numbers.At(i).(*float64)
			if (got == nil) != (want == nil) || (want != nil && math.Float64bits(*got) != math.Float64bits(*want)) {
				ht.Fatalf("point %d did not preserve its measurement or null", i)
			}
		}
	})
}

func TestQueryRejectsMalformedWireFrames(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		fault := hegel.Draw(ht, hegel.SampledFrom([]string{
			"missing times", "null time", "fraction", "integer overflow", "duplicate time", "decreasing time", "time type", "numeric type",
			"numeric overflow", "missing numbers", "short numbers", "zero rows", "negative rows", "no fields", "extra field", "wrong field order", "wrong field tag", "multi-row scalar",
		}))
		ht.Event(fault)
		first := hegel.Draw(ht, hegel.Integers(-1_000_000, 1_000_000))
		step := hegel.Draw(ht, hegel.Integers(1, 1000))
		point := hegel.Draw(ht, hegel.Integers(-1000, 1000))
		times := map[string]any{"type": "time", "values": []any{first, first + step}}
		numbers := map[string]any{"type": "number", "values": []any{nil, point}}
		fields := []any{times, numbers}
		length := 2
		switch fault {
		case "missing times":
			delete(times, "values")
		case "null time":
			times["values"] = []any{first, nil}
		case "fraction":
			times["values"] = []any{first, float64(first) + 0.5}
		case "integer overflow":
			v := hegel.Draw(ht, hegel.SampledFrom([]json.Number{"-9223372036854775809", "9223372036854775808"}))
			times["values"] = []any{first, v}
		case "duplicate time":
			times["values"] = []any{first, first}
		case "decreasing time":
			times["values"] = []any{first, first - step}
		case "time type":
			times["values"] = []any{first, fmt.Sprint(first + step)}
		case "numeric type":
			numbers["values"] = []any{nil, fmt.Sprint(point)}
		case "numeric overflow":
			numbers["values"] = []any{nil, json.Number("1e309")}
		case "missing numbers":
			delete(numbers, "values")
		case "short numbers":
			numbers["values"] = []int{point}
		case "zero rows":
			length = 0
		case "negative rows":
			length = -step
		case "no fields":
			fields = []any{}
		case "extra field":
			fields = append(fields, numbers)
		case "wrong field order":
			fields = []any{numbers, times}
		case "wrong field tag":
			numbers["type"] = "string"
		case "multi-row scalar":
			fields = []any{numbers}
		}
		wire := map[string]any{"length": length, "fields": fields}
		d := fixedQueryResponse(string(propertyJSON(ht, map[string]any{"frames": []any{wire}})))
		if frames, err := d.query(context.Background(), dataQuery("A")); err == nil || frames != nil {
			ht.Fatalf("accepted %s: %v, %v", fault, frames, err)
		}
	})
}

func TestQueryDataKeepsBatchResultsAtomicPerRef(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		kinds := hegel.Draw(ht, hegel.Lists(hegel.SampledFrom([]string{"no data", "range", "series", "malformed second frame", "malformed model", "upstream error"})).MaxSize(12))
		var queries []backend.DataQuery
		wantCalls := []string{}
		upstream := map[string]*http.Response{}
		for i, kind := range kinds {
			ht.Event(kind)
			ref := fmt.Sprintf("query-%d", i)
			q := dataQuery(ref)
			if kind == "malformed model" {
				q.JSON = json.RawMessage(hegel.Draw(ht, hegel.SampledFrom([]string{`null`, `[]`, `3`, `true`, `"model"`, `{`, `{ } null`, ``})))
			} else {
				wantCalls = append(wantCalls, ref)
			}
			queries = append(queries, q)
			switch kind {
			case "no data":
				upstream[ref] = queryReply(200, `{"frames":[]}`)
			case "range":
				upstream[ref] = queryReply(200, `{"frames":[{"length":1,"fields":[{"type":"number","values":[0]}]}]}`)
			case "series":
				upstream[ref] = queryReply(200, seriesJSON)
			case "malformed second frame":
				upstream[ref] = queryReply(200, strings.TrimSuffix(seriesJSON, `]}`)+`,{"fields":[]}]}`)
			case "upstream error":
				upstream[ref] = queryReply(422, `{"error":{"message":"invalid query"}}`)
			}
		}
		d := fixedQueryResponse("")
		var calls []string
		d.client.Transport = queryRoundTripper(func(r *http.Request) (*http.Response, error) {
			var body struct{ Query struct{ RefID string } }
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				return nil, err
			}
			ref := body.Query.RefID
			calls = append(calls, ref)
			reply := upstream[ref]
			if reply == nil {
				return nil, fmt.Errorf("unexpected ref %q", ref)
			}
			delete(upstream, ref)
			return reply, nil
		})
		result, err := d.QueryData(context.Background(), &backend.QueryDataRequest{Queries: queries})
		if err != nil || len(result.Responses) != len(queries) || !slices.Equal(calls, wantCalls) {
			ht.Fatalf("batch mismatch: result=%+v error=%v calls=%q want calls=%q", result, err, calls, wantCalls)
		}
		for i, q := range queries {
			entry, exists := result.Responses[q.RefID]
			if !exists {
				ht.Fatalf("missing ref %q", q.RefID)
			}
			switch kinds[i] {
			case "no data":
				if entry.Error != nil || len(entry.Frames) != 0 {
					ht.Fatalf("No Data changed: %+v", entry)
				}
			case "range", "series":
				if entry.Error != nil || len(entry.Frames) != 1 || entry.Frames[0].RefID != q.RefID {
					ht.Fatalf("lost frame or RefID for %s: %+v", q.RefID, entry)
				}
				if kinds[i] == "range" && *entry.Frames[0].Fields[0].At(0).(*float64) != 0 {
					ht.Fatal("real zero did not survive")
				}
			default:
				if entry.Error == nil || len(entry.Frames) != 0 {
					ht.Fatalf("expected only a per-query error for %q, got %+v", kinds[i], entry)
				}
			}
		}
	})
}

func TestQueryRejectsMalformedFrameEnvelope(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		text := hegel.Text().MaxSize(32)
		var wrongType any
		switch hegel.Draw(ht, hegel.Integers(0, 4)) {
		case 0:
			wrongType = nil
		case 1:
			wrongType = hegel.Draw(ht, hegel.Booleans())
		case 2:
			wrongType = hegel.Draw(ht, hegel.Integers[int64](math.MinInt64, math.MaxInt64))
		case 3:
			wrongType = hegel.Draw(ht, text)
		case 4:
			wrongType = map[string]string{hegel.Draw(ht, text): hegel.Draw(ht, text)}
		}
		malformedField := string(propertyJSON(ht, map[string]any{"frames": wrongType}))
		value := hegel.Draw(ht, hegel.SampledFrom([]string{`{}`, `null`, `[]`, malformedField, `{"frames":[null]}`, `{"frames":[]} {}`}))
		d := fixedQueryResponse(value)
		if frames, err := d.query(context.Background(), dataQuery("A")); err == nil || frames != nil {
			ht.Fatalf("accepted invalid envelope %s: %v, %v", value, frames, err)
		}
	})
}

func TestQueryDataUsesGrafanaEnvelopeAndPreservesSavedTarget(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		text := hegel.Text().MaxSize(24)
		ref := "live-" + hegel.Draw(ht, text)
		saved := map[string]any{"refId": "saved-" + hegel.Draw(ht, text), "from": "old from", "to": "old to",
			"filters": hegel.Draw(ht, hegel.Lists(text).MaxSize(6)), "draft": map[string]string{"expression": hegel.Draw(ht, text)},
			"optional": nil}
		fromMs := hegel.Draw(ht, hegel.Integers[int64](-2208988800000, 4102444800000))
		toMs := fromMs + hegel.Draw(ht, hegel.Integers[int64](1, 31*24*60*60*1000))
		zone := time.FixedZone("Grafana-local", hegel.Draw(ht, hegel.Integers(-14*60, 14*60))*60)
		from := time.UnixMilli(fromMs).Add(time.Duration(hegel.Draw(ht, hegel.Integers(0, 999999)))).In(zone)
		to := time.UnixMilli(toMs).Add(time.Duration(hegel.Draw(ht, hegel.Integers(0, 999999)))).In(zone)
		q := backend.DataQuery{RefID: ref, TimeRange: backend.TimeRange{From: from, To: to}, JSON: propertyJSON(ht, saved)}
		wantTarget := maps.Clone(saved)
		wantTarget["refId"] = ref
		d := fixedQueryResponse("")
		d.excludeInProgress = hegel.Draw(ht, hegel.Booleans())
		var captured []byte
		d.client.Transport = queryRoundTripper(func(r *http.Request) (*http.Response, error) {
			if r.Method != "POST" || r.URL.Path != "/api/query/v1/grafana" || r.Header.Get("Content-Type") != "application/json" ||
				r.Header.Get("Accept") != "application/json" || r.Header.Get("Authorization") != "Bearer "+d.key {
				ht.Fatalf("incorrect query request: %s %s %v", r.Method, r.URL, r.Header)
			}
			var err error
			captured, err = io.ReadAll(r.Body)
			return queryReply(200, `{"frames":[]}`), err
		})
		if _, err := d.query(context.Background(), q); err != nil {
			ht.Fatal(err)
		}
		// Compare JSON values rather than key order and escaping. RFC3339Nano's
		// parser supplies an independent oracle for the represented instants.
		var envelope map[string]json.RawMessage
		if err := json.Unmarshal(captured, &envelope); err != nil || len(envelope) != 4 {
			ht.Fatalf("wrong query envelope %s: %v", captured, err)
		}
		var exclude *bool
		if err := json.Unmarshal(envelope["excludeInProgress"], &exclude); err != nil || exclude == nil || *exclude != d.excludeInProgress {
			ht.Fatalf("wrong setting in %s", captured)
		}
		var gotTarget, normalizedTarget any
		_ = json.Unmarshal(propertyJSON(ht, wantTarget), &normalizedTarget)
		if err := json.Unmarshal(envelope["query"], &gotTarget); err != nil || !reflect.DeepEqual(gotTarget, normalizedTarget) {
			ht.Fatalf("target lost fields or used stale RefID: got %s, want %v", envelope["query"], wantTarget)
		}
		for _, bound := range []struct {
			key string
			ms  int64
		}{{"from", fromMs}, {"to", toMs}} {
			var encoded string
			if err := json.Unmarshal(envelope[bound.key], &encoded); err != nil {
				ht.Fatalf("missing %q: %v", bound.key, err)
			}
			instant, err := time.Parse(time.RFC3339Nano, encoded)
			if err != nil || instant.UnixMilli() != bound.ms || len(encoded) != 24 || !strings.HasSuffix(encoded, "Z") {
				ht.Fatalf("%s: got %q, want %d in millisecond UTC form", bound.key, encoded, bound.ms)
			}
		}
	})
}

func TestNewRoutesBothEndpointsAtTheConfiguredOrigin(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		scheme := hegel.Draw(ht, hegel.SampledFrom([]string{"http", "https", "HTTP", "HTTPS"}))
		host := hegel.Draw(ht, hegel.SampledFrom([]string{"bayou.example", "localhost", "127.0.0.1", "[::1]"}))
		port := ""
		if hegel.Draw(ht, hegel.Booleans()) {
			port = fmt.Sprintf(":%d", hegel.Draw(ht, hegel.Integers(1, 65535)))
		}
		suffix := hegel.Draw(ht, hegel.SampledFrom([]string{"", "/", "?", "#", "/?", "/#", "?x=y", "#fragment", "/path", "//", "/%2F"}))
		missingHost := hegel.Draw(ht, hegel.Booleans())
		if missingHost {
			host = ""
		}
		origin := scheme + "://" + host + port + suffix
		settings := backend.DataSourceInstanceSettings{JSONData: propertyJSON(ht, map[string]string{"apiUrl": origin}),
			DecryptedSecureJSONData: map[string]string{"queryKey": "byq_property-key"}}
		instance, err := New(context.Background(), settings)
		if missingHost || (suffix != "" && suffix != "/") {
			if err == nil {
				instance.(*Datasource).Dispose()
				ht.Fatalf("accepted non-origin %q", origin)
			}
			return
		}
		if err != nil {
			ht.Fatalf("rejected origin %q: %v", origin, err)
		}
		d := instance.(*Datasource)
		defer d.Dispose()
		var paths []string
		d.client.Transport = queryRoundTripper(func(r *http.Request) (*http.Response, error) {
			paths = append(paths, r.URL.EscapedPath())
			if r.URL.Scheme != strings.ToLower(scheme) || r.URL.Host != host+port || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.Fragment != "" {
				ht.Fatalf("origin %q produced %q", origin, r.URL)
			}
			if r.URL.Path == "/api/query/v1/metadata" {
				if r.Method != "GET" || r.Header.Get("Authorization") != "Bearer byq_property-key" || r.Header.Get("Accept") != "application/json" ||
					r.Header.Get("Content-Type") != "" || r.Body != nil && r.Body != http.NoBody {
					ht.Fatalf("incorrect metadata request: %s %s %v", r.Method, r.URL, r.Header)
				}
				return queryReply(200, `{"namespaces":[]}`), nil
			}
			return queryReply(200, `{"frames":[]}`), nil
		})
		health, healthErr := d.CheckHealth(context.Background(), &backend.CheckHealthRequest{})
		_, queryErr := d.query(context.Background(), dataQuery("A"))
		if healthErr != nil || health.Status != backend.HealthStatusOk || queryErr != nil || !slices.Equal(paths, []string{"/api/query/v1/metadata", "/api/query/v1/grafana"}) {
			ht.Fatalf("bad endpoints for %q: health=%v/%v query=%v paths=%q", origin, health, healthErr, queryErr, paths)
		}
	})
}

func TestCheckHealthRequiresMetadataArrayAndSuccessStatus(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		valid := hegel.Draw(ht, hegel.Booleans())
		status := hegel.Draw(ht, hegel.SampledFrom([]int{200, 202, 400, 401, 500, 503}))
		var body string
		if valid {
			names := hegel.Draw(ht, hegel.Lists(hegel.Text().MaxSize(15)).MaxSize(5))
			namespaces := make([]map[string]string, len(names))
			for i, name := range names {
				namespaces[i] = map[string]string{"name": name}
			}
			body = string(propertyJSON(ht, map[string]any{"namespaces": namespaces}))
		} else {
			body = hegel.Draw(ht, hegel.SampledFrom([]string{``, `{}`, `null`, `[]`, `{"namespaces":null}`, `{"namespaces":{}}`, `{"namespaces":42}`, `{"namespaces":[]} []`}))
		}
		d := fixedQueryResponse("")
		d.client.Transport = queryRoundTripper(func(_ *http.Request) (*http.Response, error) { return queryReply(status, body), nil })
		health, err := d.CheckHealth(context.Background(), &backend.CheckHealthRequest{})
		want := backend.HealthStatusError
		if valid && status >= 200 && status < 300 {
			want = backend.HealthStatusOk
		}
		if err != nil || health == nil || health.Status != want {
			ht.Fatalf("health for status %d and %q: got %v, %v; want %s", status, body, health, err, want)
		}
	})
}

func TestCallFormatsStructuredHTTPErrorWithoutCredential(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		d := fixedQueryResponse("")
		status := hegel.Draw(ht, hegel.SampledFrom([]int{400, 401, 403, 422, 429, 503}))
		message := hegel.Draw(ht, hegel.Text().MaxSize(15)) + " " + d.key
		// Draw rows in a known order, then give the transport an unordered map.
		rows := hegel.Draw(ht, hegel.Lists(hegel.Lists(hegel.Text().MaxSize(15)).MaxSize(6)).MaxSize(6))
		fields := make(map[string][]string)
		var details []string
		for i, values := range rows {
			name := fmt.Sprintf("field%d", i)
			for _, value := range values {
				detail := value + " " + d.key
				fields[name] = append(fields[name], detail)
				details = append(details, name+": "+detail)
			}
		}
		body := string(propertyJSON(ht, map[string]any{"error": map[string]any{"message": message, "fields": fields}}))
		d.client.Transport = queryRoundTripper(func(_ *http.Request) (*http.Response, error) { return queryReply(status, body), nil })
		content, err := d.call(context.Background(), "/", nil)
		want := fmt.Sprintf("BayouDB HTTP %d: %s", status, message)
		if len(details) > 0 {
			want += ": " + strings.Join(details[:min(4, len(details))], "; ")
		}
		want = strings.ReplaceAll(want, d.key, "[redacted]")
		if err == nil || err.Error() != want || content != nil {
			ht.Fatalf("status %d: got %q, %v; want %q", status, content, err, want)
		}
	})
}

func TestNewRequiresMachineCredentialFromSecureSettings(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		visibleKey := "byq_" + hegel.Draw(ht, hegel.Text().MaxSize(20))
		settings := backend.DataSourceInstanceSettings{
			JSONData:                propertyJSON(ht, map[string]string{"apiUrl": "https://bayou.example", "queryKey": visibleKey}),
			DecryptedSecureJSONData: map[string]string{"otherKey": visibleKey},
		}
		if hegel.Draw(ht, hegel.Booleans()) {
			settings.DecryptedSecureJSONData["queryKey"] = ""
		}
		instance, err := New(context.Background(), settings)
		if err == nil {
			instance.(*Datasource).Dispose()
			ht.Fatal("accepted datasource without a secure query key")
		}
		if err.Error() != "BayouDB query key is required" {
			ht.Fatalf("unexpected settings error: %v", err)
		}
	})
}

func TestCallUsesStatusTextInsteadOfUnstructuredResponse(t *testing.T) {
	hegel.Test(t, func(ht *hegel.T) {
		status := hegel.Draw(ht, hegel.SampledFrom([]int{301, 403, 404, 408, 429, 500, 502, 503}))
		raw := "raw upstream output " + hegel.Draw(ht, hegel.Text().MaxSize(60))
		d := fixedQueryResponse("")
		d.client.Transport = queryRoundTripper(func(_ *http.Request) (*http.Response, error) { return queryReply(status, raw), nil })
		content, err := d.call(context.Background(), "/", nil)
		want := fmt.Sprintf("BayouDB HTTP %d: %s", status, http.StatusText(status))
		if err == nil || err.Error() != want || content != nil {
			ht.Fatalf("status %d: got %q, %v; want %q", status, content, err, want)
		}
	})
}
