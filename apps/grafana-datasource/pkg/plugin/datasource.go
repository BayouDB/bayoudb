package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/instancemgmt"
	"github.com/grafana/grafana-plugin-sdk-go/data"
	"google.golang.org/grpc"
)

const maxResponseBytes = 8 * 1024 * 1024

type Datasource struct {
	conn              *grpc.ClientConn
	origin            string
	key               string
	excludeInProgress bool
	client            *http.Client
}

var (
	_ backend.QueryDataHandler      = (*Datasource)(nil)
	_ backend.CheckHealthHandler    = (*Datasource)(nil)
	_ instancemgmt.InstanceDisposer = (*Datasource)(nil)
)

func New(_ context.Context, settings backend.DataSourceInstanceSettings) (instancemgmt.Instance, error) {
	var options struct {
		GRPCURL           string `json:"grpcUrl"`
		APIURL            string `json:"apiUrl"`
		ExcludeInProgress bool   `json:"excludeInProgress"`
	}
	if json.Unmarshal(settings.JSONData, &options) != nil {
		return nil, errors.New("invalid BayouDB datasource settings")
	}
	origin, err := url.Parse(options.APIURL)
	if err != nil || origin.Hostname() == "" || (origin.Scheme != "http" && origin.Scheme != "https") || origin.User != nil ||
		(origin.EscapedPath() != "" && origin.EscapedPath() != "/") || origin.ForceQuery || origin.RawQuery != "" || strings.Contains(options.APIURL, "#") {
		return nil, errors.New("BayouDB API origin must be an HTTP(S) origin")
	}
	key := settings.DecryptedSecureJSONData["queryKey"]
	if key == "" {
		return nil, errors.New("BayouDB query key is required")
	}
	var conn *grpc.ClientConn
	if options.GRPCURL != "" {
		conn, err = dialQuery(options.GRPCURL)
		if err != nil {
			return nil, err
		}
	}
	return &Datasource{conn: conn, origin: (&url.URL{Scheme: origin.Scheme, Host: origin.Host}).String(), key: key, excludeInProgress: options.ExcludeInProgress,
		client: &http.Client{Timeout: 30 * time.Second, Transport: http.DefaultTransport.(*http.Transport).Clone(), CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}
func (d *Datasource) Dispose() {
	d.client.CloseIdleConnections()
	if d.conn != nil {
		d.conn.Close()
	}
}

func (d *Datasource) call(ctx context.Context, path string, body []byte) ([]byte, error) {
	method := http.MethodGet
	if body != nil {
		method = http.MethodPost
	}
	request, err := http.NewRequestWithContext(ctx, method, d.origin+path, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("invalid BayouDB request")
	}
	request.Header.Set("Authorization", "Bearer "+d.key)
	request.Header.Set("Accept", "application/json")
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := d.client.Do(request)
	if err != nil {
		return nil, errors.New("BayouDB request failed or timed out")
	}
	defer response.Body.Close()
	content, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes+1))
	if err != nil {
		return nil, errors.New("could not read BayouDB response")
	}
	if len(content) > maxResponseBytes {
		return nil, errors.New("BayouDB response exceeds 8 MiB")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		// Surface structured Query API errors, never a raw HTTP body or transport URL.
		var envelope struct {
			Error struct {
				Message string              `json:"message"`
				Fields  map[string][]string `json:"fields"`
			} `json:"error"`
		}
		_ = json.Unmarshal(content, &envelope)
		message := envelope.Error.Message
		if message == "" {
			message = http.StatusText(response.StatusCode)
		}
		keys := make([]string, 0, len(envelope.Error.Fields))
		for key := range envelope.Error.Fields {
			keys = append(keys, key)
		}
		slices.Sort(keys)
		details := make([]string, 0, 4)
		for _, key := range keys {
			for _, value := range envelope.Error.Fields[key] {
				if len(details) < 4 {
					details = append(details, key+": "+value)
				}
			}
		}
		if len(details) > 0 {
			message += ": " + strings.Join(details, "; ")
		}
		return nil, fmt.Errorf("BayouDB HTTP %d: %s", response.StatusCode, strings.ReplaceAll(message, d.key, "[redacted]"))
	}
	return content, nil
}
func (d *Datasource) CheckHealth(ctx context.Context, _ *backend.CheckHealthRequest) (*backend.CheckHealthResult, error) {
	content, err := d.call(ctx, "/api/query/v1/metadata", nil)
	var metadata struct {
		Namespaces *[]json.RawMessage `json:"namespaces"`
	}
	if err == nil && (json.Unmarshal(content, &metadata) != nil || metadata.Namespaces == nil) {
		err = errors.New("invalid BayouDB metadata response")
	}
	if err == nil && d.conn != nil {
		err = d.grpcHealth(ctx)
	}
	if err != nil {
		return &backend.CheckHealthResult{Status: backend.HealthStatusError, Message: err.Error()}, nil
	}
	return &backend.CheckHealthResult{Status: backend.HealthStatusOk, Message: "BayouDB Query API is reachable and the machine credential is authorized."}, nil
}
func (d *Datasource) QueryData(ctx context.Context, request *backend.QueryDataRequest) (*backend.QueryDataResponse, error) {
	response := backend.NewQueryDataResponse()
	for _, query := range request.Queries {
		frames, err := d.query(ctx, query)
		if err != nil {
			response.Responses[query.RefID] = backend.DataResponse{Error: err}
			continue
		}
		response.Responses[query.RefID] = backend.DataResponse{Frames: frames}
	}
	return response, nil
}
func (d *Datasource) query(ctx context.Context, query backend.DataQuery) (data.Frames, error) {
	if d.conn != nil {
		return d.evaluate(ctx, query)
	}
	// Bounds and RefID come from Grafana's envelope, never a saved dashboard range.
	var model map[string]json.RawMessage
	if json.Unmarshal(query.JSON, &model) != nil || model == nil {
		return nil, errors.New("invalid BayouDB query model")
	}
	model["refId"], _ = json.Marshal(query.RefID)
	body, err := json.Marshal(struct {
		Query             map[string]json.RawMessage `json:"query"`
		From              string                     `json:"from"`
		To                string                     `json:"to"`
		ExcludeInProgress bool                       `json:"excludeInProgress"`
	}{model, query.TimeRange.From.UTC().Format("2006-01-02T15:04:05.000Z"), query.TimeRange.To.UTC().Format("2006-01-02T15:04:05.000Z"), d.excludeInProgress})
	if err != nil {
		return nil, errors.New("invalid BayouDB query model")
	}
	content, err := d.call(ctx, "/api/query/v1/grafana", body)
	if err != nil {
		return nil, err
	}
	var envelope struct {
		Frames *[]wireFrame `json:"frames"`
	}
	if json.Unmarshal(content, &envelope) != nil || envelope.Frames == nil {
		return nil, errors.New("invalid BayouDB frame response")
	}
	frames := make(data.Frames, 0, len(*envelope.Frames))
	for _, wire := range *envelope.Frames {
		frame, err := wire.frame(query.RefID)
		if err != nil {
			return nil, err
		}
		frames = append(frames, frame)
	}
	return frames, nil
}

type wireField struct {
	// Typed gRPC fields share frame validation with the HTTP JSON decoder.
	millis  []*int64
	numbers []*float64
	Name    string            `json:"name"`
	Type    string            `json:"type"`
	Values  json.RawMessage   `json:"values"`
	Labels  map[string]string `json:"labels"`
	Config  struct {
		DisplayName string `json:"displayName"`
		Unit        string `json:"unit"`
	} `json:"config"`
}
type wireFrame struct {
	Meta   *data.FrameMeta `json:"meta"`
	Name   string          `json:"name"`
	Length int             `json:"length"`
	Fields []wireField     `json:"fields"`
}

func (w wireFrame) frame(refID string) (*data.Frame, error) {
	frame := data.NewFrame(w.Name)
	frame.RefID = refID
	// Versioned dataplane metadata lets Grafana expressions read scalar and
	// time-series collections without inferring an incompatible table shape.
	frame.Meta = &data.FrameMeta{Type: data.FrameTypeTimeSeriesMulti, TypeVersion: data.FrameTypeVersion{0, 1}}
	if w.Meta != nil {
		frame.Meta.Notices = w.Meta.Notices
		frame.Meta.Custom = w.Meta.Custom
	}
	if len(w.Fields) == 1 {
		frame.Meta.Type = data.FrameTypeNumericMulti
	}
	if w.Length < 1 || len(w.Fields) < 1 || len(w.Fields) > 2 {
		return nil, errors.New("invalid BayouDB frame shape")
	}
	for index, field := range w.Fields {
		var mapped *data.Field
		switch field.Type {
		case "time":
			if index != 0 || len(w.Fields) != 2 {
				return nil, errors.New("invalid BayouDB time field")
			}
			// The adapter emits integer epoch milliseconds. Decode them without
			// rounding through float64, before checking the emitted time order.
			millis := field.millis
			if millis == nil && json.Unmarshal(field.Values, &millis) != nil {
				return nil, errors.New("invalid BayouDB timestamp")
			}
			if len(millis) != w.Length {
				return nil, errors.New("invalid BayouDB field length")
			}
			times := make([]time.Time, len(millis))
			for i, value := range millis {
				if value == nil || (i > 0 && *value <= *millis[i-1]) {
					return nil, errors.New("invalid BayouDB timestamp order")
				}
				times[i] = time.UnixMilli(*value)
			}
			mapped = data.NewField(field.Name, nil, times)
		case "number":
			if index != len(w.Fields)-1 {
				return nil, errors.New("invalid BayouDB number field")
			}
			values := field.numbers
			if values == nil && json.Unmarshal(field.Values, &values) != nil {
				return nil, errors.New("invalid BayouDB point")
			}
			if len(values) != w.Length {
				return nil, errors.New("invalid BayouDB field length")
			}
			mapped = data.NewField(field.Name, data.Labels(field.Labels), values)
		default:
			return nil, errors.New("invalid BayouDB field type")
		}
		mapped.Config = &data.FieldConfig{DisplayName: field.Config.DisplayName, Unit: field.Config.Unit}
		frame.Fields = append(frame.Fields, mapped)
	}
	if len(w.Fields) == 1 && (w.Fields[0].Type != "number" || w.Length != 1) {
		return nil, errors.New("invalid BayouDB range stat")
	}
	return frame, nil
}
