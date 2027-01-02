"""Immutable queries. Catalog lookups and relative times are evaluated on execution."""

from __future__ import annotations

from collections.abc import AsyncGenerator, Callable, Generator
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from typing import Literal

import grpc
from google.protobuf.duration_pb2 import Duration
from google.protobuf.message import DecodeError
from google.protobuf.timestamp_pb2 import Timestamp
from typing_extensions import Self

from . import query_pb2 as p
from . import query_pb2_grpc as rpc


def last(*, days=0, hours=0, minutes=0, seconds=0) -> timedelta:
    return timedelta(days=days, hours=hours, minutes=minutes, seconds=seconds)


def _duration(d: timedelta | None):
    if d is None:
        return None
    if d.microseconds or d.days < 0:
        raise ValueError("Expected non-negative whole seconds")
    return Duration(seconds=int(d.total_seconds()))


def _timestamp(t: datetime):
    if t.utcoffset() is None:
        raise ValueError("Use timezone-aware datetimes")
    if t.astimezone(timezone.utc).microsecond % 1000:
        raise ValueError("Expected millisecond precision")
    ts = Timestamp()
    ts.FromDatetime(t)
    return ts


@dataclass(frozen=True)
class Predicate:
    _filter: p.Filter

    def __bool__(self):
        raise TypeError(
            "Combine predicates with where(first, second) instead of and/or"
        )


@dataclass(frozen=True, eq=False)
class label:
    name: str

    def __eq__(self, value):
        return self.is_in(value)

    def __ne__(self, value):
        return self.not_in(value)

    def is_in(self, *values: str) -> Predicate:
        return Predicate(p.Filter(label=self.name, op=p.IN, values=values))

    def not_in(self, *values: str) -> Predicate:
        return Predicate(p.Filter(label=self.name, op=p.NOT_IN, values=values))

    def not_like(self, *values: str) -> Predicate:
        return Predicate(p.Filter(label=self.name, op=p.NOT_LIKE, values=values))


class Expression:
    nodes = 1

    def compile(self, inputs: list[Query]) -> p.Expression:
        raise NotImplementedError

    def _binary(self, op, other, reverse=False):
        def build(inputs):
            def convert(x):
                return (
                    x.compile(inputs)
                    if isinstance(x, Expression)
                    else p.Expression(constant=x)
                )

            left, right = (other, self) if reverse else (self, other)
            return p.Expression(
                binary=p.Binary(op=op, left=convert(left), right=convert(right))
            )

        return _Formula(
            build,
            1 + self.nodes + (other.nodes if isinstance(other, Expression) else 1),
        )

    def __neg__(self) -> Expression:
        return _Formula(
            lambda inputs: p.Expression(negate=self.compile(inputs)), self.nodes + 1
        )

    def __add__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.ADD, x, False)

    def __radd__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.ADD, x, True)

    def __sub__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.SUBTRACT, x, False)

    def __rsub__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.SUBTRACT, x, True)

    def __mul__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.MULTIPLY, x, False)

    def __rmul__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.MULTIPLY, x, True)

    def __truediv__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.DIVIDE, x, False)

    def __rtruediv__(self, x: Expression | float) -> Expression:
        return self._binary(p.Binary.DIVIDE, x, True)


@dataclass(frozen=True)
class _Formula(Expression):
    build: Callable
    nodes: int

    def __post_init__(self):
        if self.nodes > 64:
            raise ValueError("Equation exceeds 64 nodes")

    def compile(self, inputs):
        return self.build(inputs)


@dataclass(frozen=True)
class Namespace:
    name: str
    by_id: bool = False

    def metric(self, name: str) -> Metric:
        return Metric(self, name)

    def metric_by_id(self, id: str) -> Metric:
        return Metric(self, id, True)

    def derived(self, name: str, version: int | None = None) -> Query:
        return Query(self, name, derived=True, selection=version)

    def derived_by_id(self, id: str, version: int | None = None) -> Query:
        return Query(self, id, by_id=True, derived=True, selection=version)

    def equation(self, expr: Expression, order: tuple[Query, ...] = ()) -> Query:
        inputs = list(order)
        formula = expr.compile(inputs)
        return Query(self, inputs=tuple(inputs), _formula=formula.SerializeToString())

    def trend(
        self,
        input: Query,
        output: Literal["slope", "line", "time_to_threshold"] = "slope",
        threshold: float | None = None,
    ) -> Query:
        return Query(
            self,
            inputs=(input,),
            _operation=p.Operation(
                trend=p.Trend(
                    output=p.Trend.Output.Value(output.upper()), threshold=threshold
                )
            ).SerializeToString(),
        )

    def correlation(self, a: Query, b: Query) -> Query:
        return Query(
            self,
            inputs=(a, b),
            _operation=p.Operation(correlation=p.Empty()).SerializeToString(),
        )

    def slo(
        self,
        good: Query,
        total: Query,
        objective: float,
        output: Literal["compliance", "burn_rate", "budget_remaining"] = "compliance",
    ) -> Query:
        return Query(
            self,
            inputs=(good, total),
            _operation=p.Operation(
                slo=p.Slo(
                    output=p.Slo.Output.Value(output.upper()), objective=objective
                )
            ).SerializeToString(),
        )

    def set(
        self,
        a: Query,
        b: Query,
        output: Literal[
            "union", "intersection", "difference", "jaccard", "intersection_ratio"
        ],
        identity_domain: str | None = None,
    ) -> Query:
        return Query(
            self,
            inputs=(a, b),
            _operation=p.Operation(
                set=p.SetOperation(
                    output=p.SetOperation.Output.Value(output.upper()),
                    identity_domain=identity_domain,
                )
            ).SerializeToString(),
        )


@dataclass(frozen=True)
class Metric:
    namespace: Namespace
    name: str
    by_id: bool = False
    selection: int | Literal["all"] | None = None

    def version(self, version: int | Literal["all"]) -> Metric:
        if version != "all" and (
            type(version) is not int or not 0 < version <= 0xFFFFFFFF
        ):
            raise ValueError("Expected a positive version number or all")
        return replace(self, selection=version)

    def _aggregate(self, **kwargs) -> Query:
        return Query(
            self.namespace,
            self.name,
            self.by_id,
            selection=self.selection,
            _aggregation=p.Aggregation(**kwargs).SerializeToString(),
        )

    def count(self) -> Query:
        return self._aggregate(scalar=p.COUNT)

    def sum(self) -> Query:
        return self._aggregate(scalar=p.SUM)

    def min(self) -> Query:
        return self._aggregate(scalar=p.MIN)

    def max(self) -> Query:
        return self._aggregate(scalar=p.MAX)

    def avg(self) -> Query:
        return self._aggregate(scalar=p.AVG)

    def first(self) -> Query:
        return self._aggregate(scalar=p.FIRST)

    def last(self) -> Query:
        return self._aggregate(scalar=p.LAST)

    def variance(self) -> Query:
        return self._aggregate(scalar=p.VARIANCE)

    def stddev(self) -> Query:
        return self._aggregate(scalar=p.STDDEV)

    def approx_distinct(self) -> Query:
        return self._aggregate(scalar=p.APPROX_DISTINCT)

    def percentiles(self, *values: float) -> Query:
        return self._aggregate(percentiles=p.Levels(values=values))

    def top_values(self, limit: int) -> Query:
        return self._aggregate(top_values=limit)


@dataclass(frozen=True, eq=False)
class Query(Expression):
    namespace: Namespace
    name: str = ""
    by_id: bool = False
    derived: bool = False
    selection: int | Literal["all"] | None = None
    _aggregation: bytes | None = None
    inputs: tuple[Query, ...] = ()
    _formula: bytes | None = None
    _operation: bytes | None = None
    groups: tuple[str, ...] = ()
    _predicates: tuple[bytes, ...] = ()

    @property
    def filters(self) -> tuple[p.Filter, ...]:
        return tuple(p.Filter.FromString(data) for data in self._predicates)

    shift: timedelta | None = None
    interval: timedelta | tuple[datetime, datetime] | None = None
    width: timedelta | None = None
    entire: bool = False
    complete: bool = False
    point_limit: int | None = None
    series_limit: int | None = None
    _ranking: bytes | None = None
    samples: int | None = None

    @property
    def aggregation(self) -> p.Aggregation | None:
        return (
            None
            if self._aggregation is None
            else p.Aggregation.FromString(self._aggregation)
        )

    @property
    def formula(self) -> p.Expression | None:
        return None if self._formula is None else p.Expression.FromString(self._formula)

    @property
    def operation(self) -> p.Operation | None:
        return (
            None if self._operation is None else p.Operation.FromString(self._operation)
        )

    @property
    def ranking(self) -> p.Ranking | None:
        return None if self._ranking is None else p.Ranking.FromString(self._ranking)

    def compile(self, inputs):
        if self not in inputs:
            inputs.append(self)
        return p.Expression(input=inputs.index(self))

    def during(self, start: timedelta | datetime, end: datetime | None = None) -> Query:
        if isinstance(start, datetime) and end is not None:
            return replace(self, interval=(start, end))
        if isinstance(start, timedelta) and end is None:
            return replace(self, interval=start)
        raise ValueError("Expected a duration or two timestamps")

    def bucket(self, width: timedelta) -> Query:
        return replace(self, width=width)

    def offset(self, offset: timedelta) -> Query:
        return replace(self, shift=offset)

    def range(self) -> Query:
        return replace(self, entire=True)

    def exclude_in_progress(self) -> Query:
        return replace(self, complete=True)

    def group_by(self, *labels: str) -> Query:
        return replace(self, groups=labels)

    def where(self, *filters: Predicate) -> Query:
        return replace(
            self,
            _predicates=self._predicates
            + tuple(f._filter.SerializeToString() for f in filters),
        )

    def sample(self, max_points: int) -> Query:
        return replace(self, samples=max_points)

    def limits(
        self, *, point_limit: int | None = None, series_limit: int | None = None
    ) -> Query:
        return replace(
            self,
            point_limit=self.point_limit if point_limit is None else point_limit,
            series_limit=self.series_limit if series_limit is None else series_limit,
        )

    def top(
        self,
        n: int,
        by: Literal["range", "peak", "latest"] = "range",
        percentile: float | None = None,
    ) -> Query:
        return replace(
            self,
            _ranking=p.Ranking(
                direction=p.Ranking.TOP,
                limit=n,
                by=p.Ranking.Score.Value(by.upper()),
                percentile=percentile,
            ).SerializeToString(),
        )

    def bottom(
        self,
        n: int,
        by: Literal["range", "peak", "latest"] = "range",
        percentile: float | None = None,
    ) -> Query:
        return replace(
            self,
            _ranking=p.Ranking(
                direction=p.Ranking.BOTTOM,
                limit=n,
                by=p.Ranking.Score.Value(by.upper()),
                percentile=percentile,
            ).SerializeToString(),
        )


def _request(q: Query, ns: str, ids: list[str]):
    if q.interval is None:
        raise ValueError("Choose a time interval")
    if isinstance(q.interval, timedelta):
        end = datetime.now(timezone.utc)
        end = end.replace(microsecond=end.microsecond // 1000 * 1000)
        start = end - q.interval
    else:
        start, end = q.interval
    window = p.Window(
        namespace_id=ns,
        start=_timestamp(start),
        end=_timestamp(end),
        time_mode=p.RANGE if q.entire else p.SERIES,
        bucket=_duration(q.width),
        point_limit=q.point_limit,
        series_limit=q.series_limit,
        exclude_in_progress=q.complete,
    )
    common = {
        "window": window,
        "offset": _duration(q.shift),
        "ranking": q.ranking,
        "lttb_max_points": q.samples,
    }
    if q.formula is not None or q.operation is not None:
        if q.groups or q.filters:
            raise ValueError("Group and filter individual inputs")
        inputs = []
        for slot, i in enumerate(q.inputs):
            if not isinstance(i.selection, int) or i.aggregation is None:
                raise ValueError("Pin base inputs in the same namespace")
            if (
                i.interval is not None
                or i.width is not None
                or i.entire
                or i.complete
                or i.ranking
                or any(
                    x is not None for x in (i.samples, i.point_limit, i.series_limit)
                )
            ):
                raise ValueError("Invalid input options")
            inputs.append(
                p.Input(
                    slot=slot,
                    definition_id=ids[slot],
                    version=i.selection,
                    aggregation=i.aggregation,
                    group_by=i.groups,
                    filters=i.filters,
                    offset=_duration(i.shift),
                )
            )
        if q.operation is not None:
            if q.shift is not None or q.ranking or q.samples is not None:
                raise ValueError("Unsupported analysis option")
            return "Analyze", p.AnalysisRequest(
                window=window, inputs=inputs, operation=q.operation
            )
        return "QueryEquation", p.EquationRequest(
            **common, inputs=inputs, formula=q.formula
        )
    req = p.QueryRequest(**common, group_by=q.groups, filters=q.filters)
    if q.derived:
        req.derived.CopyFrom(p.Derived(definition_id=ids[0], version=q.selection))
    else:
        v = (
            p.Version(all=p.Empty())
            if q.selection == "all"
            else p.Version(number=q.selection)
            if q.selection is not None
            else p.Version(current=p.Empty())
        )
        req.metric.CopyFrom(
            p.Metric(definition_id=ids[0], version=v, aggregation=q.aggregation)
        )
    return "Query", req


@dataclass(frozen=True)
class Point:
    timestamp: datetime
    value: float
    break_before: bool
    estimate: p.Estimate | None


@dataclass(frozen=True)
class Series:
    labels: dict[str, str]
    points: list[Point]
    measurement: str | float | None
    measurement_kind: str | None
    version: int | None
    source_version_id: str | None
    sampling: p.Sampling | None


@dataclass(frozen=True)
class QueryHeader:
    namespace_id: str
    definition_id: str | None
    kind: str
    start: datetime
    end: datetime
    time_mode: str
    bucket: timedelta | None
    unit: str | None
    notices: tuple[str, ...]
    operation: p.Operation | None

    @classmethod
    def from_wire(cls, h: p.Header):
        return cls(
            h.source.namespace_id,
            h.source.definition_id or None,
            p.Kind.Name(h.source.kind).lower(),
            h.start.ToDatetime(timezone.utc),
            h.end.ToDatetime(timezone.utc),
            p.TimeMode.Name(h.time_mode).lower(),
            h.bucket.ToTimedelta() if h.HasField("bucket") else None,
            h.unit if h.HasField("unit") else None,
            tuple(h.notices),
            h.operation if h.HasField("operation") else None,
        )


@dataclass(frozen=True)
class QueryResult:
    header: QueryHeader
    series: list[Series]
    name: str = field(default="", compare=False)

    _groups: tuple[str, ...] = field(default=(), compare=False, repr=False)
    _percentile: float | None = field(default=None, compare=False, repr=False)
    _ascending: bool | None = field(default=None, compare=False, repr=False)
    _estimates: bool = field(default=False, compare=False, repr=False)

    @classmethod
    def _from_query(cls, header, series, query):
        aggregation = query.aggregation
        ranking = query.ranking
        ascending = ranking.direction == p.Ranking.BOTTOM if ranking else None
        groups = query.inputs[0].groups if query.inputs else query.groups
        percentile = (
            ranking.percentile if ranking and ranking.HasField("percentile") else None
        )
        return cls(
            QueryHeader.from_wire(header),
            series,
            query.name,
            _groups=groups,
            _percentile=percentile,
            _ascending=ascending,
            _estimates=aggregation is not None and aggregation.HasField("top_values"),
        )

    def with_unit(self, unit: str | None) -> Self:
        """Supply a fallback display unit when the server did not specify one."""
        if self.header.unit or not unit:
            return self
        return replace(self, header=replace(self.header, unit=unit))

    def to_dataframe(self):
        """One pandas row per point, with UTC timestamps and label_* columns."""
        from .visualization import dataframe

        return dataframe(self)

    def plot(self):
        """Return a customizable Altair time-series chart."""
        from .visualization import plot

        return plot(self, self.to_dataframe())

    def table(self):
        """Return a searchable marimo table."""
        from .visualization import table

        return table(self.to_dataframe())

    def _display_(self):
        """Marimo's rich display protocol."""
        from .visualization import display

        return display(self)


class QueryError(Exception):
    def __init__(self, status, code, fields=None):
        super().__init__(code)
        self.status, self.code, self.fields = status, code, fields or {}

    @classmethod
    def from_rpc(cls, e):
        data = dict(e.trailing_metadata() or ()).get("bayou-error-bin")
        try:
            detail = (
                p.QueryError.FromString(data)
                if isinstance(data, bytes) and len(data) <= 4096
                else None
            )
        except DecodeError:
            detail = None
        return cls(
            e.code(),
            detail.code if detail and detail.code else e.code().name,
            {x.field: list(x.messages) for x in detail.violations} if detail else {},
        )


class _Reader:
    def __init__(self):
        self.header = None
        self.done = False
        self.remaining = self.count = self.points = 0
        self.current = None

    def check(self, condition):
        if not condition:
            raise QueryError(grpc.StatusCode.DATA_LOSS, "invalid_stream")

    def check_time(self, message, key):
        self.check(message.HasField(key))
        ts = getattr(message, key)
        self.check(
            -62135596800 <= ts.seconds <= 253402300799
            and 0 <= ts.nanos < 1000000000
            and ts.nanos % 1000000 == 0
        )

    def accept(self, r: p.Result):
        kind = r.WhichOneof("event")
        self.check(
            not self.done and kind and (self.header is not None or kind == "header")
        )
        if kind == "header":
            self.check(self.header is None)
            self.check_time(r.header, "start")
            self.check_time(r.header, "end")
            self.header = r.header
        elif kind == "series":
            self.check(self.remaining == 0)
            self.remaining = r.series.point_count
            self.count += 1
        elif kind == "chunk":
            n = len(r.chunk.points)
            self.check(0 < n <= min(self.remaining, 2048))
            for point in r.chunk.points:
                self.check_time(point, "timestamp")
            self.remaining -= n
            self.points += n
        else:
            self.check(
                not self.remaining
                and r.summary.series == self.count
                and r.summary.points == self.points
            )
            self.done = True

    def assemble(self, r):
        if r.HasField("series"):
            s = r.series
            m = s.measurement
            key = m.WhichOneof("measurement")
            value = (
                p.Scalar.Name(m.aggregate).lower()
                if key == "aggregate"
                else getattr(m, key)
                if key in ("percentile", "top_values")
                else key
            )
            self.current = Series(
                dict(s.labels),
                [],
                value,
                key,
                s.version or None,
                s.source_version_id or None,
                s.sampling if s.HasField("sampling") else None,
            )
        if r.HasField("chunk"):
            self.current.points.extend(
                Point(
                    x.timestamp.ToDatetime(timezone.utc),
                    x.value,
                    x.break_before,
                    x.estimate if x.HasField("estimate") else None,
                )
                for x in r.chunk.points
            )
        if self.current is not None and not self.remaining:
            series, self.current = self.current, None
            return series


def _add_entry(index, row):
    definition = isinstance(row, p.Definition)
    key = (row.WhichOneof("details") if definition else None, row.name)
    identifier = row.definition_id if definition else row.id
    index[key] = None if key in index else identifier


class _Base:
    _transport = grpc

    def __init__(
        self,
        endpoint: str,
        api_key: str,
        *,
        tls: bool = True,
        ca_certificates: bytes | None = None,
        timeout: float = 30,
    ):
        if not endpoint or not api_key or not 0 < timeout <= 2_147_483:
            raise ValueError(
                "Expected endpoint, query key and timeout in (0, 2147483] seconds"
            )
        if not isinstance(tls, bool):
            raise TypeError("tls must be a boolean")
        if (
            not isinstance(api_key, str)
            or not api_key.isascii()
            or not api_key.isprintable()
        ):
            raise ValueError("invalid api_key")
        options = (("grpc.max_receive_message_length", 8 * 1024 * 1024),)
        self.channel = (
            self._transport.secure_channel(
                endpoint, grpc.ssl_channel_credentials(ca_certificates), options=options
            )
            if tls
            else self._transport.insecure_channel(endpoint, options=options)
        )
        self.catalog = rpc.CatalogServiceStub(self.channel)
        self.rpc = rpc.QueryServiceStub(self.channel)
        self._options = {
            "timeout": timeout,
            "metadata": (("authorization", "Bearer " + api_key),),
        }
        self.refresh()

    def refresh(self):
        self._cache = {}

    def namespace(self, name: str) -> Namespace:
        return Namespace(name)

    def namespace_by_id(self, id: str) -> Namespace:
        return Namespace(id, True)

    def _resolve(self, q: Query):
        cache = self._cache

        def lookup(scope, kind, name):
            if scope not in cache:
                entries = yield (
                    ("ListNamespaces", p.Empty())
                    if scope is None
                    else ("ListDefinitions", p.Scope(namespace_id=scope))
                )
                cache.setdefault(scope, entries)
            match = cache[scope].get((kind, name))
            if not match:
                raise QueryError(grpc.StatusCode.NOT_FOUND, "not_found")
            return match

        def namespace_id(ns):
            if ns.by_id:
                return ns.name
            return (yield from lookup(None, None, ns.name))

        scope = yield from namespace_id(q.namespace)
        ids = []
        for i in q.inputs or (q,):
            if (yield from namespace_id(i.namespace)).lower() != scope.lower():
                raise ValueError("Pin base inputs in the same namespace")
            kind = "derived" if i.derived else "metric"
            ids.append(
                i.name if i.by_id else (yield from lookup(scope.lower(), kind, i.name))
            )
        return _request(q, scope, ids)


class QueryClient(_Base):
    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args):
        self.close()

    def close(self):
        self.channel.close()

    def _list(self, method, req, *, index_only=False):
        call = getattr(self.catalog, method)(req, **self._options)
        try:
            if index_only:
                index = {}
                for row in call:
                    _add_entry(index, row)
                return index
            return [row for row in call]
        except grpc.RpcError as e:
            raise QueryError.from_rpc(e) from e
        finally:
            call.cancel()

    def list_namespaces(self) -> list[p.Namespace]:
        return self._list("ListNamespaces", p.Empty())

    def list_definitions(self, namespace_id: str) -> list[p.Definition]:
        return self._list("ListDefinitions", p.Scope(namespace_id=namespace_id))

    def list_versions(
        self,
        namespace_id: str,
        definition_id: str,
        kind: Literal["metric", "derived_metric"] = "metric",
    ) -> list[p.VersionInfo]:
        return self._list(
            "ListVersions",
            p.Reference(
                namespace_id=namespace_id,
                definition_id=definition_id,
                kind=p.Kind.Value(kind.upper()),
            ),
        )

    def chunks(self, query: Query) -> Generator[p.Result, None, None]:
        return self._chunks(query, _Reader())

    def _chunks(self, query: Query, reader: _Reader):
        resolver = self._resolve(query)
        rows = None
        while True:
            try:
                lookup = resolver.send(rows)
            except StopIteration as finished:
                method, req = finished.value
                break
            rows = self._list(*lookup, index_only=True)
        call = getattr(self.rpc, method)(req, **self._options)
        try:
            for r in call:
                reader.accept(r)
                yield r
            reader.check(reader.done)
        except grpc.RpcError as e:
            raise QueryError.from_rpc(e) from e
        finally:
            call.cancel()

    def _stream(self, query, reader):
        chunks = self._chunks(query, reader)
        try:
            for r in chunks:
                series = reader.assemble(r)
                if series is not None:
                    yield series
        finally:
            chunks.close()

    def stream(self, query: Query) -> Generator[Series, None, None]:
        return self._stream(query, _Reader())

    def execute(self, query: Query) -> QueryResult:
        reader = _Reader()
        series = [s for s in self._stream(query, reader)]
        return QueryResult._from_query(reader.header, series, query)


class AsyncQueryClient(_Base):
    _transport = grpc.aio

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args):
        await self.close()

    async def close(self):
        await self.channel.close()

    async def _list(self, method, req, *, index_only=False):
        call = getattr(self.catalog, method)(req, **self._options)
        try:
            if index_only:
                index = {}
                async for row in call:
                    _add_entry(index, row)
                return index
            return [row async for row in call]
        except grpc.RpcError as e:
            raise QueryError.from_rpc(e) from e
        finally:
            call.cancel()

    async def list_namespaces(self) -> list[p.Namespace]:
        return await self._list("ListNamespaces", p.Empty())

    async def list_definitions(self, namespace_id: str) -> list[p.Definition]:
        return await self._list("ListDefinitions", p.Scope(namespace_id=namespace_id))

    async def list_versions(
        self,
        namespace_id: str,
        definition_id: str,
        kind: Literal["metric", "derived_metric"] = "metric",
    ) -> list[p.VersionInfo]:
        return await self._list(
            "ListVersions",
            p.Reference(
                namespace_id=namespace_id,
                definition_id=definition_id,
                kind=p.Kind.Value(kind.upper()),
            ),
        )

    def chunks(self, query: Query) -> AsyncGenerator[p.Result, None]:
        return self._chunks(query, _Reader())

    async def _chunks(self, query: Query, reader: _Reader):
        resolver = self._resolve(query)
        rows = None
        while True:
            try:
                lookup = resolver.send(rows)
            except StopIteration as finished:
                method, req = finished.value
                break
            rows = await self._list(*lookup, index_only=True)
        call = getattr(self.rpc, method)(req, **self._options)
        try:
            async for r in call:
                reader.accept(r)
                yield r
            reader.check(reader.done)
        except grpc.RpcError as e:
            raise QueryError.from_rpc(e) from e
        finally:
            call.cancel()

    async def _stream(self, query, reader):
        chunks = self._chunks(query, reader)
        try:
            async for r in chunks:
                series = reader.assemble(r)
                if series is not None:
                    yield series
        finally:
            await chunks.aclose()

    def stream(self, query: Query) -> AsyncGenerator[Series, None]:
        return self._stream(query, _Reader())

    async def execute(self, query: Query) -> QueryResult:
        reader = _Reader()
        series = [s async for s in self._stream(query, reader)]
        return QueryResult._from_query(reader.header, series, query)
