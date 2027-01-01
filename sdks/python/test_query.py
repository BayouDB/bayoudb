from datetime import timedelta

import grpc
import pytest
from bayoudb import QueryClient, QueryError, label, last
from bayoudb import query_pb2 as p
from bayoudb.query import _Reader, _request
from google.protobuf.timestamp_pb2 import Timestamp


def test_order_and_presence():
    with QueryClient("localhost:1", "test", tls=False) as c:
        ns = c.namespace_by_id("ns")
        a = ns.metric_by_id("metric").version(2).sum()
        b = a.group_by("service").where(label("region").not_like("test%"))
        q = ns.equation(100 * a / b, order=(b, a)).during(last(hours=1))
        _, req = _request(q, "ns", ["metric", "metric"])
        assert req.inputs[0].group_by == ["service"]
        assert req.inputs[1].group_by == []
        assert req.formula.binary.right.WhichOneof("node") == "input"
        assert req.formula.binary.right.input == 0
        assert req.inputs[0].filters[0].op == p.NOT_LIKE
        with pytest.raises(ValueError):
            _request(
                a.during(last(hours=1)).bucket(timedelta(milliseconds=1)),
                "ns",
                ["metric"],
            )


def test_incomplete_or_inconsistent_stream():
    reader = _Reader()
    reader.accept(p.Result(header=p.Header(start=Timestamp(), end=Timestamp())))
    reader.accept(p.Result(series=p.SeriesStart(point_count=1)))
    with pytest.raises(QueryError) as exc:
        reader.accept(p.Result(summary=p.Summary(series=1)))
    assert exc.value.status == grpc.StatusCode.DATA_LOSS
    reader.accept(p.Result(chunk=p.Points(points=[p.Point(timestamp=Timestamp())])))
    with pytest.raises(QueryError):
        reader.check(reader.done)
    reader.accept(p.Result(summary=p.Summary(series=1, points=1)))
    with pytest.raises(QueryError):
        reader.accept(p.Result(header=p.Header(start=Timestamp(), end=Timestamp())))


def test_query_tls():
    import os
    from pathlib import Path

    if "BAYOU_TEST_TLS" not in os.environ:
        pytest.skip("use sdks/run.py")
    with QueryClient(
        os.environ["BAYOU_TEST_TLS"],
        "query-test",
        ca_certificates=Path(os.environ["BAYOU_TEST_CA"]).read_bytes(),
    ) as c:
        assert c.list_namespaces()[0].name == "TLS"


@pytest.mark.parametrize("tls", [None, "", 0, 1])
def test_explicit_plaintext(tls):
    with pytest.raises(TypeError):
        QueryClient("localhost:1", "key", tls=tls)


def test_resolution_limits_and_precision():
    from datetime import datetime, timezone

    with QueryClient("localhost:1", "key", tls=False) as c:
        n = c.namespace_by_id("ns")
        a = c.namespace("default").metric("a").version(1).sum()
        b = n.metric("b").version(1).sum()
        q = (
            n.equation(a / b)
            .during(last(hours=1))
            .limits(point_limit=10)
            .limits(series_limit=2)
        )
        resolver = c._resolve(q)
        assert next(resolver)[0] == "ListNamespaces"
        assert resolver.send({(None, "default"): "ns"})[0] == "ListDefinitions"
        with pytest.raises(StopIteration) as done:
            resolver.send({("metric", name): name for name in ("a", "b")})
        _, req = done.value.value
        assert req.window.point_limit == 10 and req.window.series_limit == 2
        assert req.window.start.nanos % 1000000 == 0
        with pytest.raises(ValueError):
            next(
                c._resolve(
                    c.namespace_by_id("other").equation(a / b).during(last(days=1))
                )
            )
        boundary = datetime(2026, 1, 1, tzinfo=timezone.utc, microsecond=500)
        with pytest.raises(ValueError):
            _request(a.during(boundary, boundary + timedelta(seconds=30)), "ns", ["a"])


@pytest.mark.parametrize(
    "timeout", [float("nan"), float("inf"), float("-inf"), 0, -1, 2_147_483.001]
)
def test_finite_timeout(timeout):
    from bayoudb import AsyncQueryClient

    for client in (QueryClient, AsyncQueryClient):
        with pytest.raises(ValueError):
            client("localhost:1", "test", timeout=timeout)


def test_oversized_chunk():
    reader = _Reader()
    reader.accept(p.Result(header=p.Header(start=Timestamp(), end=Timestamp())))
    reader.accept(p.Result(series=p.SeriesStart(point_count=2049)))
    with pytest.raises(QueryError):
        reader.accept(
            p.Result(chunk=p.Points(points=[p.Point(timestamp=Timestamp())] * 2049))
        )


# The Node Hegel test supplies the same encoded streams to all three SDKs.
# Keep one Python process alive so individual cases can shrink cheaply.
async def cross_language():
    import base64
    import json
    import sys
    import traceback
    from types import SimpleNamespace

    from bayoudb import AsyncQueryClient

    class Terminal(grpc.RpcError):
        def code(self):
            return grpc.StatusCode[case["status"]]

        def trailing_metadata(self):
            return (("bayou-error-bin", b"\xff" * case["size"]),)

    class Call:
        def __init__(self, request, **kwargs):
            self.request = request

        def __iter__(self):
            yield from events
            if case.get("status"):
                raise Terminal()

        async def __aiter__(self):
            for event in self:
                yield event

        def cancel(self):
            pass

    def project(series):
        return [[x.value for x in s.points] for s in series]

    with QueryClient("localhost:1", "test") as sync:
        async with AsyncQueryClient("localhost:1", "test") as aio:
            sync.rpc = aio.rpc = SimpleNamespace(Query=Call)
            query = (
                sync.namespace_by_id("ns")
                .metric_by_id("metric")
                .sum()
                .during(last(hours=1))
            )
            for line in sys.stdin:
                try:
                    case = json.loads(line)
                    events = [
                        p.Result.FromString(base64.b64decode(b)) for b in case["events"]
                    ]
                    out = []
                    for run in (
                        lambda: sync.execute(query).series,
                        lambda: list(sync.stream(query)),
                    ):
                        try:
                            out.append(project(run()))
                        except QueryError as e:
                            out.append(e.status.name)
                    try:
                        out.append(project((await aio.execute(query)).series))
                    except QueryError as e:
                        out.append(e.status.name)
                    try:
                        out.append(project([s async for s in aio.stream(query)]))
                    except QueryError as e:
                        out.append(e.status.name)
                    print(json.dumps(out), flush=True)
                except Exception:  # noqa: BLE001 - report a failed case and keep the property worker alive
                    traceback.print_exc()
                    print("null", flush=True)


if __name__ == "__main__":
    import asyncio

    asyncio.run(cross_language())


def test_where_snapshots_predicates():
    with QueryClient("localhost:1", "test", tls=False) as c:
        f = label("region").is_in("eu")
        q = (
            c.namespace_by_id("ns")
            .metric_by_id("metric")
            .count()
            .where(f)
            .during(last(hours=1))
        )
        f._filter.values[0] = "us"
        q.filters[0].values.clear()
        for query in (q, q.group_by("region")):
            _, req = _request(query, "ns", ["metric"])
            assert list(req.filters[0].values) == ["eu"]


def test_large_series_descriptor():
    from concurrent.futures import ThreadPoolExecutor

    from bayoudb import query_pb2_grpc as rpc

    value = "a" * (5 * 1024 * 1024)

    class Service(rpc.QueryServiceServicer):
        def Query(self, request, context):
            yield p.Result(header=p.Header(start=Timestamp(), end=Timestamp()))
            yield p.Result(series=p.SeriesStart(labels={"region": value}))
            yield p.Result(summary=p.Summary(series=1))

    with ThreadPoolExecutor(max_workers=1) as pool:
        server = grpc.server(pool)
        rpc.add_QueryServiceServicer_to_server(Service(), server)
        port = server.add_insecure_port("127.0.0.1:0")
        server.start()
        try:
            with QueryClient(f"127.0.0.1:{port}", "test", tls=False) as c:
                q = (
                    c.namespace_by_id("ns")
                    .metric_by_id("metric")
                    .count()
                    .during(last(hours=1))
                )
                assert c.execute(q).series[0].labels["region"] == value
        finally:
            server.stop(0).wait()


def test_protobuf_fields_are_snapshots():
    from datetime import datetime, timezone

    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    with QueryClient("localhost:1", "key", tls=False) as c:
        ns = c.namespace_by_id("ns")
        source = ns.metric_by_id("a").version(1).sum()
        ranked = source.top(2)
        equation = ns.equation(source + 1)
        analysis = ns.trend(source)
        for q, name in [
            (ranked, "aggregation"),
            (ranked, "ranking"),
            (equation, "formula"),
            (analysis, "operation"),
        ]:
            q = q.during(start, start + timedelta(hours=1))
            before = _request(q, "ns", ["a"])
            getattr(q, name).Clear()
            assert _request(q, "ns", ["a"]) == before
        assert source.aggregation.scalar == p.SUM


def test_derived_resolution_with_shared_name():
    with QueryClient("localhost:1", "key", tls=False) as c:
        ns = c.namespace_by_id("ns")
        for q, kind, version in [
            (ns.derived("same"), "derived", None),
            (ns.metric("same").sum(), "metric", None),
            (ns.derived("same", 2), "derived", 2),
            (ns.derived_by_id("derived", 3), "derived", 3),
        ]:
            if q.by_id:
                c.refresh()
            resolver = c._resolve(q.during(last(hours=1)))
            with pytest.raises(StopIteration) as done:
                if q.derived and not q.by_id and version is None:
                    assert next(resolver)[0] == "ListDefinitions"
                    resolver.send(
                        {("metric", "same"): "metric", ("derived", "same"): "derived"}
                    )
                else:
                    next(resolver)
            _, req = done.value.value
            assert req.WhichOneof("source") == kind
            assert getattr(req, kind).definition_id == kind
            if q.derived:
                assert req.derived.HasField("version") == (version is not None)
                if version:
                    assert req.derived.version == version


def test_expanded_formula_limit():
    with QueryClient("localhost:1", "key", tls=False) as c:
        ns = c.namespace_by_id("ns")
        expr = ns.metric_by_id("m").version(1).sum()
        for _ in range(5):
            expr = expr + expr
        assert len(ns.equation(-expr).inputs) == 1
        with pytest.raises(ValueError):
            _ = expr + expr
        with pytest.raises(ValueError):
            negative = -expr
            _ = -negative


def test_catalog_message_pickle():
    import pickle

    entry = p.Definition(name="test")
    assert entry.DESCRIPTOR.file.name == "bayoudb/query.proto"
    assert pickle.loads(pickle.dumps(entry)) == entry


def test_iterator_cleanup_cancels_call():
    import asyncio
    from types import SimpleNamespace

    from bayoudb import AsyncQueryClient

    class Call:
        cancelled = False

        def __iter__(self):
            yield p.Result(header=p.Header(start=Timestamp(), end=Timestamp()))
            yield p.Result(series=p.SeriesStart())
            raise AssertionError("unexpected read")

        async def __aiter__(self):
            for e in self:
                yield e

        def cancel(self):
            self.cancelled = True

    with QueryClient("localhost:1", "test") as c:
        q = c.namespace_by_id("ns").metric_by_id("m").count().during(last(hours=1))
        for method in (c.stream, c.chunks):
            call = Call()
            c.rpc = SimpleNamespace(Query=lambda *a, response=call, **kw: response)
            it = method(q)
            next(it)
            it.close()
            assert call.cancelled

    async def run():
        async with AsyncQueryClient("localhost:1", "test") as c:
            for method in (c.stream, c.chunks):
                call = Call()
                c.rpc = SimpleNamespace(Query=lambda *a, response=call, **kw: response)
                it = method(q)
                await anext(it)
                await it.aclose()
                assert call.cancelled

    asyncio.run(run())


def test_ordered_analysis_requests():
    from types import SimpleNamespace

    class Captured(Exception):
        pass

    def capture(request, **kwargs):
        raise Captured(request)

    with QueryClient("localhost:1", "test") as c:
        c.rpc = SimpleNamespace(Analyze=capture)
        ns = c.namespace_by_id("ns")
        a, b = ns.metric_by_id("good").version(2), ns.metric_by_id("total").version(3)
        for query, operation in [
            (ns.correlation(a.avg(), b.avg()), p.Operation(correlation=p.Empty())),
            (
                ns.slo(a.count(), b.count(), 0.99, "burn_rate"),
                p.Operation(slo=p.Slo(objective=0.99, output=p.Slo.BURN_RATE)),
            ),
            (
                ns.set(a.approx_distinct(), b.approx_distinct(), "difference", "users"),
                p.Operation(
                    set=p.SetOperation(
                        output=p.SetOperation.DIFFERENCE, identity_domain="users"
                    )
                ),
            ),
        ]:
            with pytest.raises(Captured) as exc:
                c.execute(query.during(last(hours=1)))
            req = exc.value.args[0]
            assert [(i.slot, i.definition_id, i.version) for i in req.inputs] == [
                (0, "good", 2),
                (1, "total", 3),
            ]
            assert req.operation == operation


def test_partial_definition_index_is_discarded():
    import asyncio

    from bayoudb import AsyncQueryClient

    class Rows:
        def __init__(self):
            self.calls = 0
            self.cancelled = 0

        def __iter__(self):
            self.calls += 1
            yield p.Definition(
                name="same", definition_id="base", metric=p.VersionInfo()
            )
            if self.calls == 1:
                raise RuntimeError("interrupted")
            yield p.Definition(
                name="same", definition_id="derived", derived=p.DerivedInfo()
            )

        async def __aiter__(self):
            for row in self:
                yield row

        def cancel(self):
            self.cancelled += 1

    def setup(c):
        rows = Rows()
        c.catalog.ListDefinitions = lambda *args, **kwargs: rows

        def capture(req, **kwargs):
            assert req.derived.definition_id == "derived"
            raise RuntimeError("captured")

        c.rpc.Query = capture
        return rows, c.namespace_by_id("ns").derived("same").during(last(hours=1))

    with QueryClient("localhost:1", "key", tls=False) as c:
        rows, query = setup(c)
        for expected in ("interrupted", "captured", "captured"):
            with pytest.raises(RuntimeError, match=expected):
                c.execute(query)
        assert rows.calls == rows.cancelled == 2

    async def check_async():
        async with AsyncQueryClient("localhost:1", "key", tls=False) as c:
            rows, query = setup(c)
            for expected in ("interrupted", "captured", "captured"):
                with pytest.raises(RuntimeError, match=expected):
                    await c.execute(query)
            assert rows.calls == rows.cancelled == 2

    asyncio.run(check_async())


@pytest.mark.parametrize("refresh", [False, True])
def test_overlapping_discovery_uses_first_complete_index(refresh):
    with QueryClient("localhost:1", "key", tls=False) as c:
        q = c.namespace("default").metric("same").sum().during(last(hours=1))
        slow = c._resolve(q)
        assert next(slow)[0] == "ListNamespaces"
        if refresh:
            c.refresh()
        fast = c._resolve(q)
        assert next(fast)[0] == "ListNamespaces"
        for resolver, identifier in [(fast, "new"), (slow, "old")]:
            try:
                resolver.send({(None, "default"): "ns" if refresh else identifier})
            except StopIteration as done:
                assert resolver is slow and not refresh
                assert done.value[1].metric.definition_id == "new"
                continue
            with pytest.raises(StopIteration) as done:
                resolver.send({("metric", "same"): identifier})
            assert done.value.value[1].metric.definition_id == identifier
        with pytest.raises(StopIteration) as done:
            next(c._resolve(q))
        assert done.value.value[1].metric.definition_id == "new"


def test_largest_wire_timeout():
    import asyncio

    from bayoudb import AsyncQueryClient

    with QueryClient("localhost:1", "key", timeout=2_147_483):
        pass

    async def run():
        async with AsyncQueryClient("localhost:1", "key", timeout=2_147_483):
            pass

    asyncio.run(run())


def test_missing_explicit_pin_cannot_select_current():
    with QueryClient("localhost:1", "key", tls=False) as c:
        metric = c.namespace_by_id("ns").metric_by_id("m")
        for invalid in (None, False, 0, 1.5):
            with pytest.raises(ValueError):
                metric.version(invalid)
        for m, kind in [
            (metric, "current"),
            (metric.version(1), "number"),
            (metric.version("all"), "all"),
        ]:
            _, request = _request(m.sum().during(last(hours=1)), "ns", ["m"])
            assert request.metric.version.WhichOneof("selection") == kind


def test_boolean_predicates_cannot_drop_filters():
    with QueryClient("localhost:1", "key", tls=False) as c:
        q = c.namespace_by_id("ns").metric_by_id("metric").count().during(last(hours=1))
        first = label("region") == "eu"
        second = label("service") != "test"
        with pytest.raises(TypeError, match="where"):
            q.where(first and second)
        with pytest.raises(TypeError, match="where"):
            q.where(first or second)
        _, req = _request(q.where(first, second), "ns", ["metric"])
        assert list(req.filters) == [
            p.Filter(label="region", op=p.IN, values=["eu"]),
            p.Filter(label="service", op=p.NOT_IN, values=["test"]),
        ]
