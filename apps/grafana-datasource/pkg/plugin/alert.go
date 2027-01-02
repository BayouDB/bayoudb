package plugin

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"math/big"
	"regexp"
	"strings"
	"time"

	pb "github.com/bayoudb/bayoudb/sdks/go/query/v1"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/data"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/durationpb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// Saved alert targets contain editor durations, unlike dashboard requests.
// Keep fractions exact so a subsecond offset cannot round to a valid second.
var interval = regexp.MustCompile(`^([0-9]+(?:\.[0-9]+)?)([smhdw]?)$`)

func duration(raw json.RawMessage, offset bool) (*durationpb.Duration, error) {
	if len(raw) == 0 || (offset && string(raw) == `""`) {
		return nil, nil
	}
	text := string(raw)
	if raw[0] == '"' && json.Unmarshal(raw, &text) != nil {
		return nil, invalidQuery
	}
	match := interval.FindStringSubmatch(strings.TrimSpace(text))
	if match == nil {
		return nil, invalidQuery
	}
	width := map[string]int64{"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}[match[2]]
	n, ok := new(big.Rat).SetString(match[1])
	if !ok {
		return nil, invalidQuery
	}
	n.Mul(n, big.NewRat(width, 1))
	if !n.IsInt() || !n.Num().IsInt64() {
		return nil, invalidQuery
	}
	seconds := n.Num().Int64()
	if seconds > 366*86400 || (!offset && (seconds == 0 || seconds > 31*86400)) {
		return nil, invalidQuery
	}
	return &durationpb.Duration{Seconds: seconds}, nil
}

// Missing arrays default to empty in the editor contract. Explicit nulls
// are invalid and must not become a total or an unfiltered query.
type alertGroups []string

func (g *alertGroups) UnmarshalJSON(raw []byte) error {
	var groups []*string
	if json.Unmarshal(raw, &groups) != nil || groups == nil {
		return invalidQuery
	}
	*g = make(alertGroups, len(groups))
	for i, name := range groups {
		if name == nil {
			return invalidQuery
		}
		(*g)[i] = *name
	}
	return nil
}

type alertFunction struct {
	Kind    string
	Values  []float64
	Limit   uint32
	GroupBy alertGroups
	Ranking json.RawMessage
}

// The editor and HTTP validator accept exact lowercase enum names only.
func editorEnum(value string, names map[string]int32) (int32, bool) {
	key := strings.ToUpper(value)
	n, ok := names[key]
	return n, ok && strings.ToLower(key) == value
}

func (f alertFunction) aggregation() *pb.Aggregation {
	switch f.Kind {
	case "percentiles":
		return &pb.Aggregation{Function: &pb.Aggregation_Percentiles{Percentiles: &pb.Levels{Values: f.Values}}}
	case "top_values":
		return &pb.Aggregation{Function: &pb.Aggregation_TopValues{TopValues: f.Limit}}
	default:
		scalar, ok := editorEnum(f.Kind, pb.Scalar_value)
		if !ok || scalar == 0 {
			return nil
		}
		return &pb.Aggregation{Function: &pb.Aggregation_Scalar{Scalar: pb.Scalar(scalar)}}
	}
}

func parseAlertRanking(raw json.RawMessage) (*pb.Ranking, error) {
	if raw == nil {
		return nil, nil
	}
	var r struct {
		Direction, By string
		Limit         uint32
		Percentile    json.RawMessage
	}
	if json.Unmarshal(raw, &r) != nil {
		return nil, invalidQuery
	}
	var percentile *float64
	if r.Percentile != nil && (json.Unmarshal(r.Percentile, &percentile) != nil || percentile == nil) {
		return nil, invalidQuery
	}
	direction, ok := editorEnum(r.Direction, pb.Ranking_Direction_value)
	score, valid := editorEnum(r.By, pb.Ranking_Score_value)
	if !ok || !valid {
		return nil, invalidQuery
	}
	return &pb.Ranking{Direction: pb.Ranking_Direction(direction), By: pb.Ranking_Score(score), Limit: r.Limit, Percentile: percentile}, nil
}

type alertFilters []struct {
	Label, Op *string
	Values    []*string
}

func (rows *alertFilters) UnmarshalJSON(raw []byte) error {
	type filters alertFilters
	if json.Unmarshal(raw, (*filters)(rows)) != nil || *rows == nil {
		return invalidQuery
	}
	return nil
}

func (rows alertFilters) wire() ([]*pb.Filter, error) {
	var filters []*pb.Filter
	for _, r := range rows {
		if r.Label == nil || r.Op == nil || r.Values == nil {
			return nil, invalidQuery
		}
		op, ok := editorEnum(*r.Op, pb.Predicate_value)
		if !ok || op == 0 {
			return nil, invalidQuery
		}
		f := &pb.Filter{Label: *r.Label, Op: pb.Predicate(op)}
		for _, value := range r.Values {
			if value == nil {
				return nil, invalidQuery
			}
			f.Values = append(f.Values, *value)
		}
		filters = append(filters, f)
	}
	return filters, nil
}

type alertDraft struct {
	Name, Expression *string
	BucketSeconds    json.RawMessage
	Operation        map[string]any
	Inputs           []struct {
		Slot          *uint32
		DefinitionID  string
		Version       uint32
		Aggregation   alertFunction
		GroupBy       alertGroups
		Filters       alertFilters
		OffsetSeconds json.RawMessage
	}
}

func alertRequest(query backend.DataQuery, exclude bool) (*pb.GrafanaRequest, error) {
	// Decode only the active editor draft. A mode switch can leave incomplete
	// fields (including dashboard variables) in every other draft.
	var model struct {
		NamespaceID                                                          string
		SourceKind, TimeMode, DefinitionID                                   json.RawMessage
		BucketSeconds, OffsetSeconds                                         json.RawMessage
		Equation, Analysis, Version, Aggregations, GroupBy, Ranking, Filters json.RawMessage
	}
	if len(query.JSON) > 64<<10 || json.Unmarshal(query.JSON, &model) != nil {
		return nil, invalidQuery
	}
	w := &pb.Window{
		NamespaceId: model.NamespaceID, ExcludeInProgress: exclude,
		Start: timestamppb.New(query.TimeRange.From.Truncate(time.Millisecond)),
		End:   timestamppb.New(query.TimeRange.To.Truncate(time.Millisecond)),
	}
	q := &pb.GrafanaRequest{Window: w, RefId: query.RefID, SourceKind: pb.Kind_METRIC}
	if model.TimeMode != nil {
		var mode string
		if json.Unmarshal(model.TimeMode, &mode) != nil {
			return nil, invalidQuery
		}
		switch mode {
		case "series":
		case "range":
			w.TimeMode = pb.TimeMode_RANGE
		default:
			return nil, invalidQuery
		}
	}
	if model.SourceKind != nil {
		var kind string
		if json.Unmarshal(model.SourceKind, &kind) != nil {
			return nil, invalidQuery
		}
		switch kind {
		case "metric":
		case "derived_metric":
			q.SourceKind = pb.Kind_DERIVED_METRIC
		case "inline_equation":
			q.SourceKind = pb.Kind_INLINE_EQUATION
		case "analysis":
			q.SourceKind = pb.Kind_ANALYSIS
		default:
			return nil, invalidQuery
		}
	}
	var err error
	if q.SourceKind != pb.Kind_ANALYSIS {
		q.Offset, err = duration(model.OffsetSeconds, true)
		if err != nil {
			return nil, err
		}
	}
	if (q.SourceKind == pb.Kind_DERIVED_METRIC || q.SourceKind == pb.Kind_INLINE_EQUATION) && model.Ranking != nil {
		q.Ranking, err = parseAlertRanking(model.Ranking)
		if err != nil {
			return nil, err
		}
	}
	bucket := model.BucketSeconds
	switch q.SourceKind {
	case pb.Kind_METRIC, pb.Kind_DERIVED_METRIC:
		if json.Unmarshal(model.DefinitionID, &q.DefinitionId) != nil || q.DefinitionId == nil {
			return nil, invalidQuery
		}
		if model.Version != nil {
			var v struct {
				Mode   string
				Number uint32
			}
			if json.Unmarshal(model.Version, &v) != nil {
				return nil, invalidQuery
			}
			switch v.Mode {
			case "current":
			case "number":
				q.Version = &pb.Version{Selection: &pb.Version_Number{Number: v.Number}}
			case "all":
				// Derived targets resolve all-history drafts to current, like buildDerivedApiRequest.
				if q.SourceKind == pb.Kind_METRIC {
					q.Version = &pb.Version{Selection: &pb.Version_All{All: &pb.Empty{}}}
				}
			default:
				return nil, invalidQuery
			}
		}
		if model.Filters != nil {
			var filters alertFilters
			if json.Unmarshal(model.Filters, &filters) != nil || filters == nil {
				return nil, invalidQuery
			}
			q.Filters, err = filters.wire()
			if err != nil {
				return nil, err
			}
		}
		if q.SourceKind == pb.Kind_METRIC {
			var functions []alertFunction
			if json.Unmarshal(model.Aggregations, &functions) != nil {
				return nil, invalidQuery
			}
			for _, f := range functions {
				rank, err := parseAlertRanking(f.Ranking)
				if err != nil {
					return nil, err
				}
				agg := f.aggregation()
				if agg == nil {
					return nil, invalidQuery
				}
				q.Aggregations = append(q.Aggregations, &pb.Function{Aggregation: agg, GroupBy: f.GroupBy, Ranking: rank})
			}
		} else if model.GroupBy != nil && json.Unmarshal(model.GroupBy, (*alertGroups)(&q.GroupBy)) != nil {
			return nil, invalidQuery
		}
	case pb.Kind_INLINE_EQUATION, pb.Kind_ANALYSIS:
		var draft alertDraft
		if q.SourceKind == pb.Kind_INLINE_EQUATION {
			if json.Unmarshal(model.Equation, &draft) != nil {
				return nil, invalidQuery
			}
			q.Expression = draft.Expression
		} else {
			if json.Unmarshal(model.Analysis, &draft) != nil {
				return nil, invalidQuery
			}
			kind, _ := draft.Operation["kind"].(string)
			delete(draft.Operation, "kind")
			if output, ok := draft.Operation["output"].(string); ok {
				names := map[string]map[string]int32{"trend": pb.Trend_Output_value, "slo": pb.Slo_Output_value, "set": pb.SetOperation_Output_value}
				if _, valid := editorEnum(output, names[kind]); !valid {
					return nil, invalidQuery
				}
				draft.Operation["output"] = strings.ToUpper(output)
			} else if kind != "correlation" {
				return nil, invalidQuery
			}
			raw, err := json.Marshal(map[string]any{kind: draft.Operation})
			q.Operation = &pb.Operation{}
			if err != nil || protojson.Unmarshal(raw, q.Operation) != nil {
				return nil, invalidQuery
			}
		}
		bucket = draft.BucketSeconds
		q.Name = draft.Name
		for i, input := range draft.Inputs {
			if input.Slot == nil {
				return nil, invalidQuery
			}
			slot := *input.Slot
			if q.SourceKind == pb.Kind_ANALYSIS {
				if slot > 1 {
					return nil, invalidQuery
				}
				slot = uint32(i)
			}
			offset, err := duration(input.OffsetSeconds, true)
			if err != nil {
				return nil, err
			}
			filters, err := input.Filters.wire()
			if err != nil {
				return nil, err
			}
			agg := input.Aggregation.aggregation()
			if agg == nil || input.Aggregation.Kind == "top_values" {
				return nil, invalidQuery
			}
			q.Inputs = append(q.Inputs, &pb.Input{DefinitionId: input.DefinitionID, Slot: slot, Version: input.Version, Aggregation: agg, GroupBy: input.GroupBy, Filters: filters, Offset: offset})
		}
	default:
		return nil, invalidQuery
	}
	if w.TimeMode != pb.TimeMode_RANGE {
		w.Bucket, err = duration(bucket, false)
		if err != nil {
			return nil, err
		}
	}
	return q, nil
}

func (d *Datasource) evaluate(ctx context.Context, query backend.DataQuery) (data.Frames, error) {
	q, err := alertRequest(query, d.excludeInProgress)
	if err != nil {
		return nil, err
	}
	ctx, cancel := d.rpcContext(ctx)
	defer cancel()
	stream, err := pb.NewGrafanaServiceClient(d.conn).Evaluate(ctx, q)
	if err != nil {
		return nil, d.rpcError(err, nil)
	}
	frames := data.Frames{}
	budget, points := maxResponseBytes, 50000
	for {
		f, err := stream.Recv()
		if err == io.EOF {
			return frames, nil
		}
		if err != nil {
			return nil, d.rpcError(err, stream.Trailer())
		}
		budget -= proto.Size(f)
		points -= int(f.Length)
		if budget < 0 || points < 0 || len(frames) >= 1000 || f.RefId != query.RefID {
			return nil, invalidStream
		}
		frame, err := alertFrame(f)
		if err != nil {
			return nil, err
		}
		frames = append(frames, frame)
	}
}

func alertFrame(f *pb.Frame) (*data.Frame, error) {
	w := wireFrame{Name: f.Name, Length: int(f.Length), Meta: &data.FrameMeta{}}
	for _, text := range f.Notices {
		w.Meta.Notices = append(w.Meta.Notices, data.Notice{Text: text})
	}
	custom := map[string]any{}
	if r := f.Ranking; r != nil {
		custom["ranking"] = alertRankingJSON(r)
	}
	if len(f.Estimates) > 0 {
		estimates := make([]map[string]any, 0, len(f.Estimates))
		for _, e := range f.Estimates {
			if e.Bucket.CheckValid() != nil {
				return nil, invalidStream
			}
			estimates = append(estimates, map[string]any{"bucket": e.Bucket.AsTime().Format("2006-01-02T15:04:05.000Z"), "error": e.Error, "total": e.Total})
		}
		custom["estimates"] = estimates
	}
	if len(custom) > 0 {
		w.Meta.Custom = custom
	}
	for _, field := range f.Fields {
		wf := wireField{Name: field.Name, Type: strings.ToLower(field.Type.String()), Labels: field.Labels}
		wf.Config.DisplayName = field.GetDisplayName()
		wf.Config.Unit = field.GetUnit()
		if len(field.Values) != w.Length {
			return nil, invalidStream
		}
		switch field.Type {
		case pb.Field_TIME:
			wf.millis = make([]*int64, w.Length)
			for i, cell := range field.Values {
				ms := cell.GetValue()
				if cell.Value == nil || math.Trunc(ms) != ms || math.Abs(ms) > 1<<53-1 {
					return nil, invalidStream
				}
				value := int64(ms)
				wf.millis[i] = &value
			}
		case pb.Field_NUMBER:
			wf.numbers = make([]*float64, w.Length)
			for i, cell := range field.Values {
				if math.IsNaN(cell.GetValue()) || math.IsInf(cell.GetValue(), 0) {
					return nil, invalidStream
				}
				wf.numbers[i] = cell.Value
			}
		default:
			return nil, invalidStream
		}
		w.Fields = append(w.Fields, wf)
	}
	return w.frame(f.RefId)
}
func alertRankingJSON(r *pb.Ranking) map[string]any {
	result := map[string]any{"direction": strings.ToLower(r.Direction.String()), "by": strings.ToLower(r.By.String()), "limit": r.Limit}
	if r.Percentile != nil {
		result["percentile"] = *r.Percentile
	}
	return result
}
