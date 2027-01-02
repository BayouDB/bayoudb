package plugin

import (
	"context"
	"encoding/json"
	"math"
	"net"
	"strings"
	"testing"

	pb "github.com/bayoudb/bayoudb/sdks/go/query/v1"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type queryFixture struct {
	pb.UnimplementedQueryServiceServer
	pb.UnimplementedGrafanaServiceServer
	pb.UnimplementedCatalogServiceServer
	t *testing.T
}

func (f *queryFixture) ListNamespaces(_ *pb.Empty, stream grpc.ServerStreamingServer[pb.Namespace]) error {
	return stream.Send(&pb.Namespace{Id: "ns"})
}
func (f *queryFixture) Query(q *pb.QueryRequest, stream grpc.ServerStreamingServer[pb.Result]) error {
	if q.GetMetric().GetAggregation().GetScalar() != pb.Scalar_SUM || q.GetLttbMaxPoints() != 75 {
		f.t.Error("bad metric request")
	}
	events := []*pb.Result{
		{Event: &pb.Result_Header{Header: &pb.Header{Source: &pb.Reference{Kind: pb.Kind_METRIC}, Start: q.Window.Start, End: q.Window.End}}},
		{Event: &pb.Result_Series{Series: &pb.SeriesStart{Measurement: &pb.Measurement{Measurement: &pb.Measurement_Aggregate{Aggregate: pb.Scalar_SUM}}, PointCount: 1, SourceVersionId: proto.String("v"), Version: proto.Uint32(1)}}},
		{Event: &pb.Result_Chunk{Chunk: &pb.Points{Points: []*pb.Point{{Timestamp: timestamppb.Now()}}}}},
		{Event: &pb.Result_Summary{Summary: &pb.Summary{Series: 1, Points: 1}}},
	}
	switch q.Window.NamespaceId {
	case "multi", "truncated":
		second := proto.Clone(events[1]).(*pb.Result)
		second.GetSeries().Labels = map[string]string{"zone": "east"}
		events[1].GetSeries().PointCount = 2
		if q.Window.NamespaceId == "truncated" {
			events[1].GetSeries().PointCount = 3
		}
		chunk := proto.Clone(events[2]).(*pb.Result)
		chunk.GetChunk().Points[0].Value = 5
		chunk.GetChunk().Points[0].Timestamp.Seconds++
		events[3].GetSummary().Series = 2
		events[3].GetSummary().Points = 3
		events = []*pb.Result{events[0], events[1], events[2], chunk, second, events[2], events[3]}
	case "oversize":
		events[1].GetSeries().Labels = map[string]string{"test": strings.Repeat(`\`, maxResponseBytes/2)}
	case "missing":
		events = events[:3]
	case "wrong":
		events[3].GetSummary().Points = 2
	case "order":
		events[1], events[2] = events[2], events[1]
	}
	for _, e := range events {
		if err := stream.Send(e); err != nil {
			return err
		}
	}
	if q.Window.NamespaceId == "failed" {
		return status.Error(codes.Unavailable, "byq_secret")
	}
	return nil
}

func (f *queryFixture) Evaluate(q *pb.GrafanaRequest, stream grpc.ServerStreamingServer[pb.Frame]) error {
	if q.RefId == "stale" || q.Window.Start.Seconds != 1767225600 || !q.Window.ExcludeInProgress || q.Aggregations[0].Aggregation.GetScalar() != pb.Scalar_SUM {
		f.t.Error("invalid alert request")
	}
	err := stream.Send(&pb.Frame{RefId: q.RefId, Length: 1, Notices: []string{"approximate"}, Fields: []*pb.Field{{Name: "sum", Values: []*pb.Cell{{Value: proto.Float64(0)}}, Labels: map[string]string{"region": "us"}}}})
	if q.RefId == "B" {
		return status.Error(codes.Internal, "byq_secret")
	}
	return err
}

func grpcFixture(t *testing.T) *Datasource {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer(grpc.StreamInterceptor(func(srv any, s grpc.ServerStream, info *grpc.StreamServerInfo, handler grpc.StreamHandler) error {
		auth := metadata.ValueFromIncomingContext(s.Context(), "authorization")
		if len(auth) != 1 || auth[0] != "Bearer byq_secret" {
			t.Error("missing credential")
		}
		if _, ok := s.Context().Deadline(); !ok {
			t.Error("missing deadline")
		}
		return handler(srv, s)
	}))
	fixture := &queryFixture{t: t}
	pb.RegisterQueryServiceServer(server, fixture)
	pb.RegisterGrafanaServiceServer(server, fixture)
	pb.RegisterCatalogServiceServer(server, fixture)
	go server.Serve(listener)
	t.Cleanup(server.Stop)
	settings, _ := json.Marshal(map[string]any{"apiUrl": "http://localhost:1", "grpcUrl": "http://" + listener.Addr().String(), "excludeInProgress": true})
	instance, err := New(context.Background(), backend.DataSourceInstanceSettings{JSONData: settings, DecryptedSecureJSONData: map[string]string{"queryKey": "byq_secret"}})
	if err != nil {
		t.Fatal(err)
	}
	d := instance.(*Datasource)
	t.Cleanup(d.Dispose)
	return d
}

func TestGRPCDashboard(t *testing.T) {
	d := grpcFixture(t)
	if err := d.grpcHealth(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, ns := range []string{"ok", "multi", "truncated", "missing", "wrong", "order", "failed", "oversize"} {
		body := []byte(`{"window":{"namespaceId":"` + ns + `","start":"2026-01-01T00:00:00Z","end":"2026-01-01T01:00:00Z"},"metric":{"definitionId":"metric","version":{"current":{}},"aggregation":{"scalar":"SUM"}},"lttbMaxPoints":75}`)
		out, err := d.dashboard(t.Context(), "query", body)
		if ns == "multi" {
			var events []map[string]any
			if err != nil || json.Unmarshal(out, &events) != nil || len(events) != 7 || events[3]["chunk"] == nil || events[4]["series"] == nil {
				t.Fatalf("bad multi series: %s %v", out, err)
			}
		} else if ns == "ok" {
			if err != nil || !strings.Contains(string(out), `"value":0`) {
				t.Fatalf("%s: %v", out, err)
			}
		} else if err == nil || out != nil || strings.Contains(err.Error(), d.key) {
			t.Fatalf("%s: partial or unsafe result: %d bytes %v", ns, len(out), err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if d.grpcHealth(ctx) == nil {
		t.Fatal("ignored cancellation")
	}
}
func TestGRPCAlerts(t *testing.T) {
	d := grpcFixture(t)
	response, err := d.QueryData(t.Context(), &backend.QueryDataRequest{Queries: []backend.DataQuery{dataQuery("A"), dataQuery("B")}})
	if err != nil {
		t.Fatal(err)
	}
	a, b := response.Responses["A"], response.Responses["B"]
	if a.Error != nil || len(a.Frames) != 1 || a.Frames[0].Fields[0].Labels["region"] != "us" || a.Frames[0].Meta.Notices[0].Text != "approximate" {
		t.Fatalf("bad frame: %+v", a)
	}
	if b.Error == nil || len(b.Frames) != 0 || strings.Contains(b.Error.Error(), d.key) {
		t.Fatalf("unsafe response: %+v", b)
	}
}

func TestGRPCAlertDraft(t *testing.T) {
	q := dataQuery("A")
	q.JSON = []byte(`{"namespaceId":"ns","sourceKind":"inline_equation","definitionId":{},"bucketSeconds":"$inactive","offsetSeconds":"1.5h","equation":{"expression":"A","bucketSeconds":"5m","inputs":[{"slot":0,"version":2,"aggregation":{"kind":"percentiles","values":[0.95]},"filters":[{"label":"region","op":"not_in","values":["us"]}]}]}}`)
	r, err := alertRequest(q, false)
	if err != nil || r.Window.Bucket.Seconds != 300 || r.Offset.Seconds != 5400 || r.Inputs[0].Filters[0].Op != pb.Predicate_NOT_IN || r.Inputs[0].Aggregation.GetPercentiles().Values[0] != 0.95 {
		t.Fatalf("%v %v", r, err)
	}
	for _, bad := range []string{"0.001s", "$offset", "1.00000000000000001h"} {
		invalid := q
		invalid.JSON = []byte(strings.Replace(string(q.JSON), "1.5h", bad, 1))
		if _, err := alertRequest(invalid, false); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
}

func TestGRPCOriginsAndErrors(t *testing.T) {
	for _, origin := range []string{"dns:///other", "https://key@example.com", "http://example.com/path", "https://example.com?token=test", "http://example.com#fragment"} {
		if conn, err := dialQuery(origin); err == nil {
			conn.Close()
			t.Errorf("accepted %s", origin)
		}
	}
	conn, err := dialQuery("http://[::1]")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if conn.Target() != "dns:///[::1]:80" {
		t.Fatal(conn.Target())
	}
	d := Datasource{key: "byq_secret"}
	raw, err := proto.Marshal(&pb.QueryError{Violations: []*pb.Violation{{Field: "filters", Messages: []string{"invalid byq_secret"}}}})
	if err != nil {
		t.Fatal(err)
	}
	got := d.rpcError(status.Error(codes.InvalidArgument, "private"), metadata.Pairs("bayou-error-bin", string(raw)))
	if got.Error() != "BayouDB gRPC InvalidArgument: filters: invalid [redacted]" {
		t.Fatal(got)
	}
}

func TestGRPCRejectsNullSelections(t *testing.T) {
	for _, target := range []string{
		`{"sourceKind":"inline_equation","equation":{"expression":"A","inputs":[{"slot":0,"definitionId":"metric","version":1,"aggregation":{"kind":"sum"},"filters":null}]}}`,
		`{"sourceKind":"analysis","analysis":{"operation":{"kind":"trend","output":"line"},"inputs":[{"slot":0,"definitionId":"metric","version":1,"aggregation":{"kind":"sum"},"groupBy":null}]}}`,
		`{"sourceKind":"derived_metric","definitionId":"derived","groupBy":null}`,
		`{"definitionId":"metric","aggregations":[{"kind":"sum","groupBy":[null]}]}`,
	} {
		q := dataQuery("A")
		q.JSON = []byte(strings.NewReplacer("[null]", "[]", "null", "[]").Replace(target))
		if _, err := alertRequest(q, false); err != nil {
			t.Fatalf("valid empty selection rejected: %s: %v", q.JSON, err)
		}
		q.JSON = []byte(target)
		if _, err := alertRequest(q, false); err == nil {
			t.Errorf("accepted null selection: %s", target)
		}
	}
}

func TestAlertSelectors(t *testing.T) {
	q := dataQuery("A")
	for _, selector := range []string{`"sourceKind":null`, `"timeMode":null`, `"sourceKind":""`, `"timeMode":""`, `"sourceKind":"METRIC"`} {
		q.JSON = []byte(`{` + selector + `,"definitionId":"metric","aggregations":[{"kind":"sum"}]}`)
		if _, err := alertRequest(q, false); err == nil {
			t.Errorf("accepted %s", selector)
		}
	}
	for _, kind := range []string{"metric", "derived_metric"} {
		q.JSON = []byte(`{"sourceKind":"` + kind + `","definitionId":"metric","aggregations":[{"kind":"sum"}],"version":{"mode":"all"}}`)
		r, err := alertRequest(q, false)
		if err != nil || (r.Version.GetAll() != nil) != (kind == "metric") {
			t.Errorf("wrong version for %s: %v %v", kind, r, err)
		}
		q.JSON = []byte(strings.Replace(string(q.JSON), `"all"`, `"number","number":4`, 1))
		r, err = alertRequest(q, false)
		if err != nil || r.Version.GetNumber() != 4 {
			t.Errorf("lost pin for %s", kind)
		}
	}
}

func TestAlertOperations(t *testing.T) {
	for _, tc := range []struct {
		operation, mode, fn string
		count               int
		want                *pb.Operation
	}{
		{`{"kind":"trend","output":"time_to_threshold","threshold":7}`, "series", "sum", 1, &pb.Operation{Operation: &pb.Operation_Trend{Trend: &pb.Trend{Output: pb.Trend_TIME_TO_THRESHOLD, Threshold: proto.Float64(7)}}}},
		{`{"kind":"correlation"}`, "series", "sum", 2, &pb.Operation{Operation: &pb.Operation_Correlation{Correlation: &pb.Empty{}}}},
		{`{"kind":"slo","output":"burn_rate","objective":0.99}`, "range", "count", 2, &pb.Operation{Operation: &pb.Operation_Slo{Slo: &pb.Slo{Output: pb.Slo_BURN_RATE, Objective: 0.99}}}},
		{`{"kind":"set","output":"jaccard","identityDomain":"customer"}`, "range", "approx_distinct", 2, &pb.Operation{Operation: &pb.Operation_Set{Set: &pb.SetOperation{Output: pb.SetOperation_JACCARD, IdentityDomain: proto.String("customer")}}}},
	} {
		q := dataQuery("A")
		var inputs []map[string]any
		for i := 0; i < tc.count; i++ {
			inputs = append(inputs, map[string]any{"slot": i, "definitionId": "metric", "version": i + 1, "aggregation": map[string]string{"kind": tc.fn}, "groupBy": []string{"zone"}, "offsetSeconds": "1h"})
		}
		bucket := "1m"
		if tc.mode == "range" {
			bucket = "$inactive"
		}
		q.JSON, _ = json.Marshal(map[string]any{"sourceKind": "analysis", "timeMode": tc.mode, "analysis": map[string]any{"operation": json.RawMessage(tc.operation), "inputs": inputs, "bucketSeconds": bucket}})
		r, err := alertRequest(q, false)
		if err != nil || !proto.Equal(r.Operation, tc.want) || len(r.Inputs) != tc.count || (r.Window.Bucket == nil) != (tc.mode == "range") {
			t.Fatalf("%s: %v %v", tc.operation, r, err)
		}
		for i, input := range r.Inputs {
			if input.Slot != uint32(i) || input.Version != uint32(i+1) || input.Offset.Seconds != 3600 || input.GroupBy[0] != "zone" {
				t.Fatalf("bad input %v", input)
			}
		}
	}
}

type resourceCapture struct{ status int }

func (c *resourceCapture) Send(r *backend.CallResourceResponse) error {
	c.status = r.Status
	return nil
}
func TestResourceValidation(t *testing.T) {
	oversized := []byte(`{"window":{"namespaceId":"` + strings.Repeat("x", 64<<10) + `"}}`)
	d := grpcFixture(t)
	for _, tc := range []struct {
		method, path string
		body         []byte
		want         int
	}{
		{"POST", "query", oversized, 413}, {"POST", "equation", oversized, 413}, {"POST", "analysis", oversized, 413},
		{"GET", "query", nil, 405}, {"POST", "missing", nil, 404}, {"POST", "query", []byte("{"), 400}, {"POST", "equation", make([]byte, 1<<20+1), 413},
	} {
		c := &resourceCapture{}
		err := d.CallResource(t.Context(), &backend.CallResourceRequest{Path: tc.path, Method: tc.method, Body: tc.body}, c)
		if err != nil || c.status != tc.want {
			t.Errorf("%s %s returned %d %v", tc.method, tc.path, c.status, err)
		}
	}
}

func TestAlertFrameCells(t *testing.T) {
	timeField := &pb.Field{Type: pb.Field_TIME, Values: []*pb.Cell{{Value: proto.Float64(1)}, {Value: proto.Float64(2)}}}
	number := &pb.Field{Values: []*pb.Cell{{Value: proto.Float64(0)}, {}}}
	frame := &pb.Frame{Length: 2, Fields: []*pb.Field{timeField, number}}
	mapped, err := alertFrame(frame)
	if err != nil || mapped.Fields[1].At(1).(*float64) != nil {
		t.Fatalf("bad gap %v", err)
	}
	for _, ms := range []float64{1, 1.5, math.NaN(), math.Inf(1)} {
		timeField.Values[1].Value = &ms
		if _, err := alertFrame(frame); err == nil {
			t.Errorf("accepted timestamp %v", ms)
		}
	}
	timeField.Values[1].Value = proto.Float64(2)
	number.Values[0].Value = proto.Float64(math.Inf(1))
	if _, err := alertFrame(frame); err == nil {
		t.Error("accepted nonfinite point")
	}
}

func TestAlertRejectsInvalidEnumsAndSlots(t *testing.T) {
	for _, target := range []string{
		`{"definitionId":"metric","aggregations":[{"kind":"SUM"}]}`,
		`{"definitionId":"metric","aggregations":[{"kind":"sum","ranking":{"by":"Peak","direction":"top","limit":2}}]}`,
		`{"definitionId":"metric","aggregations":[{"kind":"sum"}],"filters":[{"label":"zone","op":"IN","values":["east"]}]}`,
		`{"sourceKind":"analysis","analysis":{"operation":{"kind":"trend","output":"SLOPE"},"inputs":[{"slot":0,"definitionId":"metric","version":1,"aggregation":{"kind":"sum"}}]}}`,
		`{"sourceKind":"analysis","analysis":{"operation":{"kind":"trend","output":"slope"},"inputs":[{"slot":2,"definitionId":"metric","version":1,"aggregation":{"kind":"sum"}}]}}`,
	} {
		q := dataQuery("A")
		q.JSON = []byte(target)
		if _, err := alertRequest(q, false); err == nil {
			t.Errorf("accepted invalid selector: %s", target)
		}
	}
}

func TestAlertRankingPresence(t *testing.T) {
	for _, tc := range []struct {
		option string
		valid  bool
	}{
		{"", true},
		{`,"ranking":null`, false},
		{`,"ranking":{"direction":"top","by":"peak","limit":5,"percentile":null}`, false},
		{`,"ranking":{"direction":"top","by":"peak","limit":5}`, true},
	} {
		q := dataQuery("A")
		q.JSON = []byte(`{"definitionId":"metric","aggregations":[{"kind":"sum","groupBy":["region"]` + tc.option + `}]}`)
		r, err := alertRequest(q, false)
		if (err == nil) != tc.valid {
			t.Errorf("%s: %v", tc.option, err)
		}
		if err == nil && tc.option != "" && r.Aggregations[0].Ranking.GetLimit() != 5 {
			t.Error("lost ranking")
		}
	}
}

func TestTopValuesOnlyForBaseMetrics(t *testing.T) {
	q := dataQuery("A")
	q.JSON = []byte(`{"definitionId":"metric","aggregations":[{"kind":"top_values","limit":5}]}`)
	r, err := alertRequest(q, false)
	if err != nil || r.Aggregations[0].Aggregation.GetTopValues() != 5 {
		t.Fatalf("base metric: %v %v", r, err)
	}
	for _, target := range []string{
		`{"sourceKind":"inline_equation","equation":{"expression":"A","inputs":[{"slot":0,"definitionId":"metric","version":1,"aggregation":{"kind":"sum"}}]}}`,
		`{"sourceKind":"analysis","analysis":{"operation":{"kind":"trend","output":"line"},"inputs":[{"slot":0,"definitionId":"metric","version":1,"aggregation":{"kind":"sum"}}]}}`,
	} {
		q.JSON = []byte(target)
		if _, err := alertRequest(q, false); err != nil {
			t.Fatalf("valid input: %v", err)
		}
		q.JSON = []byte(strings.Replace(target, `"kind":"sum"`, `"kind":"top_values","limit":5`, 1))
		if _, err := alertRequest(q, false); err == nil {
			t.Errorf("accepted top_values: %s", q.JSON)
		}
	}
}
