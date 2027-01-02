package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	pb "github.com/bayoudb/bayoudb/sdks/go/query/v1"
	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

var _ backend.CallResourceHandler = (*Datasource)(nil)

const maxRPCRequestBytes = 64 << 10

var oversizedRequest = errors.New("BayouDB gRPC request exceeds 64 KiB")
var invalidStream = errors.New("invalid BayouDB gRPC stream")
var invalidQuery = errors.New("invalid BayouDB gRPC query")

func dialQuery(origin string) (*grpc.ClientConn, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" || u.User != nil || (u.EscapedPath() != "" && u.EscapedPath() != "/") || strings.ContainsAny(origin, "?#") || strings.HasSuffix(u.Host, ":") || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("BayouDB gRPC endpoint must be an HTTP(S) origin")
	}
	authority := u.Host
	creds := credentials.NewTLS(nil)
	if u.Scheme == "http" {
		creds = insecure.NewCredentials()
		// grpc-go defaults to port 443 even for plaintext channels.
		if u.Port() == "" {
			authority = net.JoinHostPort(u.Hostname(), "80")
		}
	}
	// Use only the configured authority. Never accept a resolver URI from a dashboard.
	conn, err := grpc.NewClient("dns:///"+authority, grpc.WithTransportCredentials(creds), grpc.WithDisableServiceConfig(), grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(maxResponseBytes), grpc.MaxCallSendMsgSize(maxRPCRequestBytes)))
	if err != nil {
		return nil, errors.New("invalid BayouDB gRPC endpoint")
	}
	return conn, nil
}

func (d *Datasource) rpcContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(metadata.NewOutgoingContext(ctx, metadata.Pairs("authorization", "Bearer "+d.key)), 30*time.Second)
}

func (d *Datasource) rpcError(err error, trailer metadata.MD) error {
	message := "BayouDB gRPC " + status.Code(err).String()
	// Only show structured field violations. Transport errors can include endpoint details.
	for _, raw := range trailer.Get("bayou-error-bin") {
		var detail pb.QueryError
		if proto.Unmarshal([]byte(raw), &detail) == nil {
			for _, v := range detail.Violations {
				if len(v.Messages) > 0 {
					message += ": " + v.Field + ": " + v.Messages[0]
					break
				}
			}
		}
	}
	return errors.New(strings.ReplaceAll(message, d.key, "[redacted]"))
}

func (d *Datasource) grpcHealth(ctx context.Context) error {
	ctx, cancel := d.rpcContext(ctx)
	defer cancel()
	stream, err := pb.NewCatalogServiceClient(d.conn).ListNamespaces(ctx, &pb.Empty{})
	if err != nil {
		return d.rpcError(err, nil)
	}
	for {
		_, err = stream.Recv()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return d.rpcError(err, stream.Trailer())
		}
	}
}

// Grafana resource calls carry protobuf JSON, never a destination or credentials.
func (d *Datasource) CallResource(ctx context.Context, r *backend.CallResourceRequest, sender backend.CallResourceResponseSender) error {
	code := http.StatusOK
	var body []byte
	var err error
	switch {
	case d.conn == nil:
		code, err = http.StatusNotFound, invalidQuery
	case r.Method != "POST":
		code, err = http.StatusMethodNotAllowed, invalidQuery
	case len(r.Body) > 1<<20:
		code, err = http.StatusRequestEntityTooLarge, invalidQuery
	case r.Path == "health":
		err = d.grpcHealth(ctx)
		body = []byte("{}")
	case r.Path == "query" || r.Path == "analysis" || r.Path == "equation":
		body, err = d.dashboard(ctx, r.Path, r.Body)
		if errors.Is(err, oversizedRequest) {
			code = http.StatusRequestEntityTooLarge
		} else if errors.Is(err, invalidQuery) {
			code = http.StatusBadRequest
		}
	default:
		code, err = http.StatusNotFound, invalidQuery
	}
	if err != nil {
		if code == http.StatusOK {
			code = http.StatusBadGateway
		}
		body, _ = json.Marshal(map[string]string{"message": err.Error()})
	}
	return sender.Send(&backend.CallResourceResponse{Status: code, Headers: map[string][]string{"Content-Type": {"application/json"}}, Body: body})
}

func decodeDashboard(body []byte, request proto.Message) error {
	if protojson.Unmarshal(body, request) != nil {
		return invalidQuery
	}
	if proto.Size(request) > maxRPCRequestBytes {
		return oversizedRequest
	}
	return nil
}

func (d *Datasource) dashboard(ctx context.Context, path string, body []byte) ([]byte, error) {
	ctx, cancel := d.rpcContext(ctx)
	defer cancel()
	client := pb.NewQueryServiceClient(d.conn)
	var stream grpc.ServerStreamingClient[pb.Result]
	var err error
	switch path {
	case "query":
		var q pb.QueryRequest
		if err := decodeDashboard(body, &q); err != nil {
			return nil, err
		}
		stream, err = client.Query(ctx, &q)
	case "equation":
		var q pb.EquationRequest
		if err := decodeDashboard(body, &q); err != nil {
			return nil, err
		}
		stream, err = client.QueryEquation(ctx, &q)
	case "analysis":
		var q pb.AnalysisRequest
		if err := decodeDashboard(body, &q); err != nil {
			return nil, err
		}
		stream, err = client.Analyze(ctx, &q)
	default:
		return nil, invalidQuery
	}
	if err != nil {
		return nil, d.rpcError(err, nil)
	}

	// Buffer until both the summary and final OK arrive. Never return partial data.
	events := []byte{'['}
	var series, points, remaining uint32
	done := false
	budget := maxResponseBytes
	for {
		event, err := stream.Recv()
		if err == io.EOF {
			if !done {
				return nil, invalidStream
			}
			return append(events, ']'), nil
		}
		if err != nil {
			return nil, d.rpcError(err, stream.Trailer())
		}
		budget -= proto.Size(event)
		if budget < 0 || done || (len(events) == 1) != (event.GetHeader() != nil) {
			return nil, invalidStream
		}
		switch e := event.Event.(type) {
		case *pb.Result_Header:
			if e.Header.Source == nil {
				return nil, invalidStream
			}
		case *pb.Result_Series:
			if remaining != 0 || series >= 1000 || e.Series.PointCount > 50000-points || (path == "query" && e.Series.GetMeasurement().GetMeasurement() == nil) {
				return nil, invalidStream
			}
			remaining = e.Series.PointCount
			series++
		case *pb.Result_Chunk:
			n := uint32(len(e.Chunk.Points))
			if n == 0 || n > remaining || n > 2048 {
				return nil, invalidStream
			}
			remaining -= n
			points += n
		case *pb.Result_Summary:
			if remaining != 0 || series != e.Summary.Series || points != e.Summary.Points {
				return nil, invalidStream
			}
			done = true
		default:
			return nil, invalidStream
		}
		raw, err := (protojson.MarshalOptions{EmitDefaultValues: true}).Marshal(event)
		if err != nil {
			return nil, invalidStream
		}
		// Reserve the closing bracket and include separators in the JSON budget.
		if len(events) > 1 {
			events = append(events, ',')
		}
		if len(raw) > maxResponseBytes-len(events)-1 {
			return nil, errors.New("BayouDB response exceeds 8 MiB")
		}
		events = append(events, raw...)
	}
}
