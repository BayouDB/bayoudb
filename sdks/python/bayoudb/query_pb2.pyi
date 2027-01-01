import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf import duration_pb2 as _duration_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class Kind(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    KIND_UNSPECIFIED: _ClassVar[Kind]
    METRIC: _ClassVar[Kind]
    DERIVED_METRIC: _ClassVar[Kind]
    INLINE_EQUATION: _ClassVar[Kind]
    ANALYSIS: _ClassVar[Kind]

class TimeMode(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    SERIES: _ClassVar[TimeMode]
    RANGE: _ClassVar[TimeMode]

class Scalar(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    SCALAR_UNSPECIFIED: _ClassVar[Scalar]
    COUNT: _ClassVar[Scalar]
    MIN: _ClassVar[Scalar]
    MAX: _ClassVar[Scalar]
    SUM: _ClassVar[Scalar]
    AVG: _ClassVar[Scalar]
    FIRST: _ClassVar[Scalar]
    LAST: _ClassVar[Scalar]
    VARIANCE: _ClassVar[Scalar]
    STDDEV: _ClassVar[Scalar]
    APPROX_DISTINCT: _ClassVar[Scalar]

class Predicate(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    PREDICATE_UNSPECIFIED: _ClassVar[Predicate]
    IN: _ClassVar[Predicate]
    NOT_IN: _ClassVar[Predicate]
    NOT_LIKE: _ClassVar[Predicate]
KIND_UNSPECIFIED: Kind
METRIC: Kind
DERIVED_METRIC: Kind
INLINE_EQUATION: Kind
ANALYSIS: Kind
SERIES: TimeMode
RANGE: TimeMode
SCALAR_UNSPECIFIED: Scalar
COUNT: Scalar
MIN: Scalar
MAX: Scalar
SUM: Scalar
AVG: Scalar
FIRST: Scalar
LAST: Scalar
VARIANCE: Scalar
STDDEV: Scalar
APPROX_DISTINCT: Scalar
PREDICATE_UNSPECIFIED: Predicate
IN: Predicate
NOT_IN: Predicate
NOT_LIKE: Predicate

class Empty(_message.Message):
    __slots__ = ()
    def __init__(self) -> None: ...

class Namespace(_message.Message):
    __slots__ = ("id", "name", "is_default")
    ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    IS_DEFAULT_FIELD_NUMBER: _ClassVar[int]
    id: str
    name: str
    is_default: bool
    def __init__(self, id: _Optional[str] = ..., name: _Optional[str] = ..., is_default: _Optional[bool] = ...) -> None: ...

class Scope(_message.Message):
    __slots__ = ("namespace_id",)
    NAMESPACE_ID_FIELD_NUMBER: _ClassVar[int]
    namespace_id: str
    def __init__(self, namespace_id: _Optional[str] = ...) -> None: ...

class Reference(_message.Message):
    __slots__ = ("namespace_id", "kind", "definition_id")
    NAMESPACE_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    DEFINITION_ID_FIELD_NUMBER: _ClassVar[int]
    namespace_id: str
    kind: Kind
    definition_id: str
    def __init__(self, namespace_id: _Optional[str] = ..., kind: _Optional[_Union[Kind, str]] = ..., definition_id: _Optional[str] = ...) -> None: ...

class Label(_message.Message):
    __slots__ = ("name", "path")
    NAME_FIELD_NUMBER: _ClassVar[int]
    PATH_FIELD_NUMBER: _ClassVar[int]
    name: str
    path: str
    def __init__(self, name: _Optional[str] = ..., path: _Optional[str] = ...) -> None: ...

class Dimension(_message.Message):
    __slots__ = ("id", "name")
    ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    id: str
    name: str
    def __init__(self, id: _Optional[str] = ..., name: _Optional[str] = ...) -> None: ...

class Issue(_message.Message):
    __slots__ = ("slot", "alias", "issue", "unavailable_reason")
    SLOT_FIELD_NUMBER: _ClassVar[int]
    ALIAS_FIELD_NUMBER: _ClassVar[int]
    ISSUE_FIELD_NUMBER: _ClassVar[int]
    UNAVAILABLE_REASON_FIELD_NUMBER: _ClassVar[int]
    slot: int
    alias: str
    issue: str
    unavailable_reason: str
    def __init__(self, slot: _Optional[int] = ..., alias: _Optional[str] = ..., issue: _Optional[str] = ..., unavailable_reason: _Optional[str] = ...) -> None: ...

class AnalysisInfo(_message.Message):
    __slots__ = ("time_mode", "notices")
    TIME_MODE_FIELD_NUMBER: _ClassVar[int]
    NOTICES_FIELD_NUMBER: _ClassVar[int]
    time_mode: TimeMode
    notices: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, time_mode: _Optional[_Union[TimeMode, str]] = ..., notices: _Optional[_Iterable[str]] = ...) -> None: ...

class DerivedInfo(_message.Message):
    __slots__ = ("status", "minimum_granularity_seconds", "granularity_exceeds_range", "dimensions", "output_unit", "formula_summary", "dependency_issues", "analysis")
    STATUS_FIELD_NUMBER: _ClassVar[int]
    MINIMUM_GRANULARITY_SECONDS_FIELD_NUMBER: _ClassVar[int]
    GRANULARITY_EXCEEDS_RANGE_FIELD_NUMBER: _ClassVar[int]
    DIMENSIONS_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_UNIT_FIELD_NUMBER: _ClassVar[int]
    FORMULA_SUMMARY_FIELD_NUMBER: _ClassVar[int]
    DEPENDENCY_ISSUES_FIELD_NUMBER: _ClassVar[int]
    ANALYSIS_FIELD_NUMBER: _ClassVar[int]
    status: str
    minimum_granularity_seconds: int
    granularity_exceeds_range: bool
    dimensions: _containers.RepeatedCompositeFieldContainer[Dimension]
    output_unit: str
    formula_summary: str
    dependency_issues: _containers.RepeatedCompositeFieldContainer[Issue]
    analysis: AnalysisInfo
    def __init__(self, status: _Optional[str] = ..., minimum_granularity_seconds: _Optional[int] = ..., granularity_exceeds_range: _Optional[bool] = ..., dimensions: _Optional[_Iterable[_Union[Dimension, _Mapping]]] = ..., output_unit: _Optional[str] = ..., formula_summary: _Optional[str] = ..., dependency_issues: _Optional[_Iterable[_Union[Issue, _Mapping]]] = ..., analysis: _Optional[_Union[AnalysisInfo, _Mapping]] = ...) -> None: ...

class MetricInfo(_message.Message):
    __slots__ = ("value_type", "granularity_seconds", "labels")
    VALUE_TYPE_FIELD_NUMBER: _ClassVar[int]
    GRANULARITY_SECONDS_FIELD_NUMBER: _ClassVar[int]
    LABELS_FIELD_NUMBER: _ClassVar[int]
    value_type: str
    granularity_seconds: int
    labels: _containers.RepeatedCompositeFieldContainer[Label]
    def __init__(self, value_type: _Optional[str] = ..., granularity_seconds: _Optional[int] = ..., labels: _Optional[_Iterable[_Union[Label, _Mapping]]] = ...) -> None: ...

class VersionInfo(_message.Message):
    __slots__ = ("namespace", "definition_id", "source_version_id", "version", "metric", "derived")
    NAMESPACE_FIELD_NUMBER: _ClassVar[int]
    DEFINITION_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    METRIC_FIELD_NUMBER: _ClassVar[int]
    DERIVED_FIELD_NUMBER: _ClassVar[int]
    namespace: Namespace
    definition_id: str
    source_version_id: str
    version: int
    metric: MetricInfo
    derived: DerivedInfo
    def __init__(self, namespace: _Optional[_Union[Namespace, _Mapping]] = ..., definition_id: _Optional[str] = ..., source_version_id: _Optional[str] = ..., version: _Optional[int] = ..., metric: _Optional[_Union[MetricInfo, _Mapping]] = ..., derived: _Optional[_Union[DerivedInfo, _Mapping]] = ...) -> None: ...

class Definition(_message.Message):
    __slots__ = ("namespace", "definition_id", "name", "description", "description_omitted", "current_version", "metric", "derived")
    NAMESPACE_FIELD_NUMBER: _ClassVar[int]
    DEFINITION_ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_OMITTED_FIELD_NUMBER: _ClassVar[int]
    CURRENT_VERSION_FIELD_NUMBER: _ClassVar[int]
    METRIC_FIELD_NUMBER: _ClassVar[int]
    DERIVED_FIELD_NUMBER: _ClassVar[int]
    namespace: Namespace
    definition_id: str
    name: str
    description: str
    description_omitted: bool
    current_version: int
    metric: VersionInfo
    derived: DerivedInfo
    def __init__(self, namespace: _Optional[_Union[Namespace, _Mapping]] = ..., definition_id: _Optional[str] = ..., name: _Optional[str] = ..., description: _Optional[str] = ..., description_omitted: _Optional[bool] = ..., current_version: _Optional[int] = ..., metric: _Optional[_Union[VersionInfo, _Mapping]] = ..., derived: _Optional[_Union[DerivedInfo, _Mapping]] = ...) -> None: ...

class Window(_message.Message):
    __slots__ = ("namespace_id", "start", "end", "time_mode", "bucket", "series_limit", "point_limit", "exclude_in_progress")
    NAMESPACE_ID_FIELD_NUMBER: _ClassVar[int]
    START_FIELD_NUMBER: _ClassVar[int]
    END_FIELD_NUMBER: _ClassVar[int]
    TIME_MODE_FIELD_NUMBER: _ClassVar[int]
    BUCKET_FIELD_NUMBER: _ClassVar[int]
    SERIES_LIMIT_FIELD_NUMBER: _ClassVar[int]
    POINT_LIMIT_FIELD_NUMBER: _ClassVar[int]
    EXCLUDE_IN_PROGRESS_FIELD_NUMBER: _ClassVar[int]
    namespace_id: str
    start: _timestamp_pb2.Timestamp
    end: _timestamp_pb2.Timestamp
    time_mode: TimeMode
    bucket: _duration_pb2.Duration
    series_limit: int
    point_limit: int
    exclude_in_progress: bool
    def __init__(self, namespace_id: _Optional[str] = ..., start: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., end: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., time_mode: _Optional[_Union[TimeMode, str]] = ..., bucket: _Optional[_Union[datetime.timedelta, _duration_pb2.Duration, _Mapping]] = ..., series_limit: _Optional[int] = ..., point_limit: _Optional[int] = ..., exclude_in_progress: _Optional[bool] = ...) -> None: ...

class Version(_message.Message):
    __slots__ = ("current", "number", "all")
    CURRENT_FIELD_NUMBER: _ClassVar[int]
    NUMBER_FIELD_NUMBER: _ClassVar[int]
    ALL_FIELD_NUMBER: _ClassVar[int]
    current: Empty
    number: int
    all: Empty
    def __init__(self, current: _Optional[_Union[Empty, _Mapping]] = ..., number: _Optional[int] = ..., all: _Optional[_Union[Empty, _Mapping]] = ...) -> None: ...

class Levels(_message.Message):
    __slots__ = ("values",)
    VALUES_FIELD_NUMBER: _ClassVar[int]
    values: _containers.RepeatedScalarFieldContainer[float]
    def __init__(self, values: _Optional[_Iterable[float]] = ...) -> None: ...

class Aggregation(_message.Message):
    __slots__ = ("scalar", "percentiles", "top_values")
    SCALAR_FIELD_NUMBER: _ClassVar[int]
    PERCENTILES_FIELD_NUMBER: _ClassVar[int]
    TOP_VALUES_FIELD_NUMBER: _ClassVar[int]
    scalar: Scalar
    percentiles: Levels
    top_values: int
    def __init__(self, scalar: _Optional[_Union[Scalar, str]] = ..., percentiles: _Optional[_Union[Levels, _Mapping]] = ..., top_values: _Optional[int] = ...) -> None: ...

class Filter(_message.Message):
    __slots__ = ("label", "op", "values")
    LABEL_FIELD_NUMBER: _ClassVar[int]
    OP_FIELD_NUMBER: _ClassVar[int]
    VALUES_FIELD_NUMBER: _ClassVar[int]
    label: str
    op: Predicate
    values: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, label: _Optional[str] = ..., op: _Optional[_Union[Predicate, str]] = ..., values: _Optional[_Iterable[str]] = ...) -> None: ...

class Ranking(_message.Message):
    __slots__ = ("direction", "limit", "by", "percentile")
    class Direction(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        TOP: _ClassVar[Ranking.Direction]
        BOTTOM: _ClassVar[Ranking.Direction]
    TOP: Ranking.Direction
    BOTTOM: Ranking.Direction
    class Score(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        RANGE: _ClassVar[Ranking.Score]
        PEAK: _ClassVar[Ranking.Score]
        LATEST: _ClassVar[Ranking.Score]
    RANGE: Ranking.Score
    PEAK: Ranking.Score
    LATEST: Ranking.Score
    DIRECTION_FIELD_NUMBER: _ClassVar[int]
    LIMIT_FIELD_NUMBER: _ClassVar[int]
    BY_FIELD_NUMBER: _ClassVar[int]
    PERCENTILE_FIELD_NUMBER: _ClassVar[int]
    direction: Ranking.Direction
    limit: int
    by: Ranking.Score
    percentile: float
    def __init__(self, direction: _Optional[_Union[Ranking.Direction, str]] = ..., limit: _Optional[int] = ..., by: _Optional[_Union[Ranking.Score, str]] = ..., percentile: _Optional[float] = ...) -> None: ...

class Metric(_message.Message):
    __slots__ = ("definition_id", "version", "aggregation")
    DEFINITION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    AGGREGATION_FIELD_NUMBER: _ClassVar[int]
    definition_id: str
    version: Version
    aggregation: Aggregation
    def __init__(self, definition_id: _Optional[str] = ..., version: _Optional[_Union[Version, _Mapping]] = ..., aggregation: _Optional[_Union[Aggregation, _Mapping]] = ...) -> None: ...

class Derived(_message.Message):
    __slots__ = ("definition_id", "version")
    DEFINITION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    definition_id: str
    version: int
    def __init__(self, definition_id: _Optional[str] = ..., version: _Optional[int] = ...) -> None: ...

class QueryRequest(_message.Message):
    __slots__ = ("window", "metric", "derived", "group_by", "filters", "offset", "ranking", "lttb_max_points")
    WINDOW_FIELD_NUMBER: _ClassVar[int]
    METRIC_FIELD_NUMBER: _ClassVar[int]
    DERIVED_FIELD_NUMBER: _ClassVar[int]
    GROUP_BY_FIELD_NUMBER: _ClassVar[int]
    FILTERS_FIELD_NUMBER: _ClassVar[int]
    OFFSET_FIELD_NUMBER: _ClassVar[int]
    RANKING_FIELD_NUMBER: _ClassVar[int]
    LTTB_MAX_POINTS_FIELD_NUMBER: _ClassVar[int]
    window: Window
    metric: Metric
    derived: Derived
    group_by: _containers.RepeatedScalarFieldContainer[str]
    filters: _containers.RepeatedCompositeFieldContainer[Filter]
    offset: _duration_pb2.Duration
    ranking: Ranking
    lttb_max_points: int
    def __init__(self, window: _Optional[_Union[Window, _Mapping]] = ..., metric: _Optional[_Union[Metric, _Mapping]] = ..., derived: _Optional[_Union[Derived, _Mapping]] = ..., group_by: _Optional[_Iterable[str]] = ..., filters: _Optional[_Iterable[_Union[Filter, _Mapping]]] = ..., offset: _Optional[_Union[datetime.timedelta, _duration_pb2.Duration, _Mapping]] = ..., ranking: _Optional[_Union[Ranking, _Mapping]] = ..., lttb_max_points: _Optional[int] = ...) -> None: ...

class Input(_message.Message):
    __slots__ = ("slot", "definition_id", "version", "aggregation", "group_by", "filters", "offset")
    SLOT_FIELD_NUMBER: _ClassVar[int]
    DEFINITION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    AGGREGATION_FIELD_NUMBER: _ClassVar[int]
    GROUP_BY_FIELD_NUMBER: _ClassVar[int]
    FILTERS_FIELD_NUMBER: _ClassVar[int]
    OFFSET_FIELD_NUMBER: _ClassVar[int]
    slot: int
    definition_id: str
    version: int
    aggregation: Aggregation
    group_by: _containers.RepeatedScalarFieldContainer[str]
    filters: _containers.RepeatedCompositeFieldContainer[Filter]
    offset: _duration_pb2.Duration
    def __init__(self, slot: _Optional[int] = ..., definition_id: _Optional[str] = ..., version: _Optional[int] = ..., aggregation: _Optional[_Union[Aggregation, _Mapping]] = ..., group_by: _Optional[_Iterable[str]] = ..., filters: _Optional[_Iterable[_Union[Filter, _Mapping]]] = ..., offset: _Optional[_Union[datetime.timedelta, _duration_pb2.Duration, _Mapping]] = ...) -> None: ...

class Binary(_message.Message):
    __slots__ = ("op", "left", "right")
    class Operator(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        OPERATOR_UNSPECIFIED: _ClassVar[Binary.Operator]
        ADD: _ClassVar[Binary.Operator]
        SUBTRACT: _ClassVar[Binary.Operator]
        MULTIPLY: _ClassVar[Binary.Operator]
        DIVIDE: _ClassVar[Binary.Operator]
    OPERATOR_UNSPECIFIED: Binary.Operator
    ADD: Binary.Operator
    SUBTRACT: Binary.Operator
    MULTIPLY: Binary.Operator
    DIVIDE: Binary.Operator
    OP_FIELD_NUMBER: _ClassVar[int]
    LEFT_FIELD_NUMBER: _ClassVar[int]
    RIGHT_FIELD_NUMBER: _ClassVar[int]
    op: Binary.Operator
    left: Expression
    right: Expression
    def __init__(self, op: _Optional[_Union[Binary.Operator, str]] = ..., left: _Optional[_Union[Expression, _Mapping]] = ..., right: _Optional[_Union[Expression, _Mapping]] = ...) -> None: ...

class Expression(_message.Message):
    __slots__ = ("input", "constant", "negate", "binary")
    INPUT_FIELD_NUMBER: _ClassVar[int]
    CONSTANT_FIELD_NUMBER: _ClassVar[int]
    NEGATE_FIELD_NUMBER: _ClassVar[int]
    BINARY_FIELD_NUMBER: _ClassVar[int]
    input: int
    constant: float
    negate: Expression
    binary: Binary
    def __init__(self, input: _Optional[int] = ..., constant: _Optional[float] = ..., negate: _Optional[_Union[Expression, _Mapping]] = ..., binary: _Optional[_Union[Binary, _Mapping]] = ...) -> None: ...

class EquationRequest(_message.Message):
    __slots__ = ("window", "inputs", "formula", "offset", "ranking", "lttb_max_points")
    WINDOW_FIELD_NUMBER: _ClassVar[int]
    INPUTS_FIELD_NUMBER: _ClassVar[int]
    FORMULA_FIELD_NUMBER: _ClassVar[int]
    OFFSET_FIELD_NUMBER: _ClassVar[int]
    RANKING_FIELD_NUMBER: _ClassVar[int]
    LTTB_MAX_POINTS_FIELD_NUMBER: _ClassVar[int]
    window: Window
    inputs: _containers.RepeatedCompositeFieldContainer[Input]
    formula: Expression
    offset: _duration_pb2.Duration
    ranking: Ranking
    lttb_max_points: int
    def __init__(self, window: _Optional[_Union[Window, _Mapping]] = ..., inputs: _Optional[_Iterable[_Union[Input, _Mapping]]] = ..., formula: _Optional[_Union[Expression, _Mapping]] = ..., offset: _Optional[_Union[datetime.timedelta, _duration_pb2.Duration, _Mapping]] = ..., ranking: _Optional[_Union[Ranking, _Mapping]] = ..., lttb_max_points: _Optional[int] = ...) -> None: ...

class Trend(_message.Message):
    __slots__ = ("output", "threshold")
    class Output(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        SLOPE: _ClassVar[Trend.Output]
        LINE: _ClassVar[Trend.Output]
        TIME_TO_THRESHOLD: _ClassVar[Trend.Output]
    SLOPE: Trend.Output
    LINE: Trend.Output
    TIME_TO_THRESHOLD: Trend.Output
    OUTPUT_FIELD_NUMBER: _ClassVar[int]
    THRESHOLD_FIELD_NUMBER: _ClassVar[int]
    output: Trend.Output
    threshold: float
    def __init__(self, output: _Optional[_Union[Trend.Output, str]] = ..., threshold: _Optional[float] = ...) -> None: ...

class Slo(_message.Message):
    __slots__ = ("output", "objective")
    class Output(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        COMPLIANCE: _ClassVar[Slo.Output]
        BURN_RATE: _ClassVar[Slo.Output]
        BUDGET_REMAINING: _ClassVar[Slo.Output]
    COMPLIANCE: Slo.Output
    BURN_RATE: Slo.Output
    BUDGET_REMAINING: Slo.Output
    OUTPUT_FIELD_NUMBER: _ClassVar[int]
    OBJECTIVE_FIELD_NUMBER: _ClassVar[int]
    output: Slo.Output
    objective: float
    def __init__(self, output: _Optional[_Union[Slo.Output, str]] = ..., objective: _Optional[float] = ...) -> None: ...

class SetOperation(_message.Message):
    __slots__ = ("output", "identity_domain")
    class Output(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        UNION: _ClassVar[SetOperation.Output]
        INTERSECTION: _ClassVar[SetOperation.Output]
        DIFFERENCE: _ClassVar[SetOperation.Output]
        JACCARD: _ClassVar[SetOperation.Output]
        INTERSECTION_RATIO: _ClassVar[SetOperation.Output]
    UNION: SetOperation.Output
    INTERSECTION: SetOperation.Output
    DIFFERENCE: SetOperation.Output
    JACCARD: SetOperation.Output
    INTERSECTION_RATIO: SetOperation.Output
    OUTPUT_FIELD_NUMBER: _ClassVar[int]
    IDENTITY_DOMAIN_FIELD_NUMBER: _ClassVar[int]
    output: SetOperation.Output
    identity_domain: str
    def __init__(self, output: _Optional[_Union[SetOperation.Output, str]] = ..., identity_domain: _Optional[str] = ...) -> None: ...

class Operation(_message.Message):
    __slots__ = ("trend", "correlation", "slo", "set")
    TREND_FIELD_NUMBER: _ClassVar[int]
    CORRELATION_FIELD_NUMBER: _ClassVar[int]
    SLO_FIELD_NUMBER: _ClassVar[int]
    SET_FIELD_NUMBER: _ClassVar[int]
    trend: Trend
    correlation: Empty
    slo: Slo
    set: SetOperation
    def __init__(self, trend: _Optional[_Union[Trend, _Mapping]] = ..., correlation: _Optional[_Union[Empty, _Mapping]] = ..., slo: _Optional[_Union[Slo, _Mapping]] = ..., set: _Optional[_Union[SetOperation, _Mapping]] = ...) -> None: ...

class AnalysisRequest(_message.Message):
    __slots__ = ("window", "inputs", "operation")
    WINDOW_FIELD_NUMBER: _ClassVar[int]
    INPUTS_FIELD_NUMBER: _ClassVar[int]
    OPERATION_FIELD_NUMBER: _ClassVar[int]
    window: Window
    inputs: _containers.RepeatedCompositeFieldContainer[Input]
    operation: Operation
    def __init__(self, window: _Optional[_Union[Window, _Mapping]] = ..., inputs: _Optional[_Iterable[_Union[Input, _Mapping]]] = ..., operation: _Optional[_Union[Operation, _Mapping]] = ...) -> None: ...

class Header(_message.Message):
    __slots__ = ("source", "start", "end", "time_mode", "bucket", "unit", "notices", "operation")
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    START_FIELD_NUMBER: _ClassVar[int]
    END_FIELD_NUMBER: _ClassVar[int]
    TIME_MODE_FIELD_NUMBER: _ClassVar[int]
    BUCKET_FIELD_NUMBER: _ClassVar[int]
    UNIT_FIELD_NUMBER: _ClassVar[int]
    NOTICES_FIELD_NUMBER: _ClassVar[int]
    OPERATION_FIELD_NUMBER: _ClassVar[int]
    source: Reference
    start: _timestamp_pb2.Timestamp
    end: _timestamp_pb2.Timestamp
    time_mode: TimeMode
    bucket: _duration_pb2.Duration
    unit: str
    notices: _containers.RepeatedScalarFieldContainer[str]
    operation: Operation
    def __init__(self, source: _Optional[_Union[Reference, _Mapping]] = ..., start: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., end: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., time_mode: _Optional[_Union[TimeMode, str]] = ..., bucket: _Optional[_Union[datetime.timedelta, _duration_pb2.Duration, _Mapping]] = ..., unit: _Optional[str] = ..., notices: _Optional[_Iterable[str]] = ..., operation: _Optional[_Union[Operation, _Mapping]] = ...) -> None: ...

class Sampling(_message.Message):
    __slots__ = ("applied", "original_points", "returned_points", "requested_max_points", "effective_max_points")
    APPLIED_FIELD_NUMBER: _ClassVar[int]
    ORIGINAL_POINTS_FIELD_NUMBER: _ClassVar[int]
    RETURNED_POINTS_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_MAX_POINTS_FIELD_NUMBER: _ClassVar[int]
    EFFECTIVE_MAX_POINTS_FIELD_NUMBER: _ClassVar[int]
    applied: bool
    original_points: int
    returned_points: int
    requested_max_points: int
    effective_max_points: int
    def __init__(self, applied: _Optional[bool] = ..., original_points: _Optional[int] = ..., returned_points: _Optional[int] = ..., requested_max_points: _Optional[int] = ..., effective_max_points: _Optional[int] = ...) -> None: ...

class Measurement(_message.Message):
    __slots__ = ("derived", "aggregate", "percentile", "top_values")
    DERIVED_FIELD_NUMBER: _ClassVar[int]
    AGGREGATE_FIELD_NUMBER: _ClassVar[int]
    PERCENTILE_FIELD_NUMBER: _ClassVar[int]
    TOP_VALUES_FIELD_NUMBER: _ClassVar[int]
    derived: Empty
    aggregate: Scalar
    percentile: float
    top_values: str
    def __init__(self, derived: _Optional[_Union[Empty, _Mapping]] = ..., aggregate: _Optional[_Union[Scalar, str]] = ..., percentile: _Optional[float] = ..., top_values: _Optional[str] = ...) -> None: ...

class SeriesStart(_message.Message):
    __slots__ = ("source_version_id", "version", "measurement", "labels", "sampling", "point_count")
    class LabelsEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    SOURCE_VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    MEASUREMENT_FIELD_NUMBER: _ClassVar[int]
    LABELS_FIELD_NUMBER: _ClassVar[int]
    SAMPLING_FIELD_NUMBER: _ClassVar[int]
    POINT_COUNT_FIELD_NUMBER: _ClassVar[int]
    source_version_id: str
    version: int
    measurement: Measurement
    labels: _containers.ScalarMap[str, str]
    sampling: Sampling
    point_count: int
    def __init__(self, source_version_id: _Optional[str] = ..., version: _Optional[int] = ..., measurement: _Optional[_Union[Measurement, _Mapping]] = ..., labels: _Optional[_Mapping[str, str]] = ..., sampling: _Optional[_Union[Sampling, _Mapping]] = ..., point_count: _Optional[int] = ...) -> None: ...

class Estimate(_message.Message):
    __slots__ = ("error", "total")
    ERROR_FIELD_NUMBER: _ClassVar[int]
    TOTAL_FIELD_NUMBER: _ClassVar[int]
    error: int
    total: int
    def __init__(self, error: _Optional[int] = ..., total: _Optional[int] = ...) -> None: ...

class Point(_message.Message):
    __slots__ = ("timestamp", "value", "estimate", "break_before")
    TIMESTAMP_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    ESTIMATE_FIELD_NUMBER: _ClassVar[int]
    BREAK_BEFORE_FIELD_NUMBER: _ClassVar[int]
    timestamp: _timestamp_pb2.Timestamp
    value: float
    estimate: Estimate
    break_before: bool
    def __init__(self, timestamp: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., value: _Optional[float] = ..., estimate: _Optional[_Union[Estimate, _Mapping]] = ..., break_before: _Optional[bool] = ...) -> None: ...

class Points(_message.Message):
    __slots__ = ("points",)
    POINTS_FIELD_NUMBER: _ClassVar[int]
    points: _containers.RepeatedCompositeFieldContainer[Point]
    def __init__(self, points: _Optional[_Iterable[_Union[Point, _Mapping]]] = ...) -> None: ...

class Summary(_message.Message):
    __slots__ = ("series", "points")
    SERIES_FIELD_NUMBER: _ClassVar[int]
    POINTS_FIELD_NUMBER: _ClassVar[int]
    series: int
    points: int
    def __init__(self, series: _Optional[int] = ..., points: _Optional[int] = ...) -> None: ...

class Result(_message.Message):
    __slots__ = ("header", "series", "chunk", "summary")
    HEADER_FIELD_NUMBER: _ClassVar[int]
    SERIES_FIELD_NUMBER: _ClassVar[int]
    CHUNK_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    header: Header
    series: SeriesStart
    chunk: Points
    summary: Summary
    def __init__(self, header: _Optional[_Union[Header, _Mapping]] = ..., series: _Optional[_Union[SeriesStart, _Mapping]] = ..., chunk: _Optional[_Union[Points, _Mapping]] = ..., summary: _Optional[_Union[Summary, _Mapping]] = ...) -> None: ...

class Violation(_message.Message):
    __slots__ = ("field", "messages")
    FIELD_FIELD_NUMBER: _ClassVar[int]
    MESSAGES_FIELD_NUMBER: _ClassVar[int]
    field: str
    messages: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, field: _Optional[str] = ..., messages: _Optional[_Iterable[str]] = ...) -> None: ...

class QueryError(_message.Message):
    __slots__ = ("code", "violations")
    CODE_FIELD_NUMBER: _ClassVar[int]
    VIOLATIONS_FIELD_NUMBER: _ClassVar[int]
    code: str
    violations: _containers.RepeatedCompositeFieldContainer[Violation]
    def __init__(self, code: _Optional[str] = ..., violations: _Optional[_Iterable[_Union[Violation, _Mapping]]] = ...) -> None: ...

class Function(_message.Message):
    __slots__ = ("aggregation", "group_by", "ranking")
    AGGREGATION_FIELD_NUMBER: _ClassVar[int]
    GROUP_BY_FIELD_NUMBER: _ClassVar[int]
    RANKING_FIELD_NUMBER: _ClassVar[int]
    aggregation: Aggregation
    group_by: _containers.RepeatedScalarFieldContainer[str]
    ranking: Ranking
    def __init__(self, aggregation: _Optional[_Union[Aggregation, _Mapping]] = ..., group_by: _Optional[_Iterable[str]] = ..., ranking: _Optional[_Union[Ranking, _Mapping]] = ...) -> None: ...

class GrafanaRequest(_message.Message):
    __slots__ = ("window", "ref_id", "source_kind", "definition_id", "version", "aggregations", "group_by", "filters", "ranking", "offset", "inputs", "name", "expression", "operation")
    WINDOW_FIELD_NUMBER: _ClassVar[int]
    REF_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_KIND_FIELD_NUMBER: _ClassVar[int]
    DEFINITION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    AGGREGATIONS_FIELD_NUMBER: _ClassVar[int]
    GROUP_BY_FIELD_NUMBER: _ClassVar[int]
    FILTERS_FIELD_NUMBER: _ClassVar[int]
    RANKING_FIELD_NUMBER: _ClassVar[int]
    OFFSET_FIELD_NUMBER: _ClassVar[int]
    INPUTS_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    EXPRESSION_FIELD_NUMBER: _ClassVar[int]
    OPERATION_FIELD_NUMBER: _ClassVar[int]
    window: Window
    ref_id: str
    source_kind: Kind
    definition_id: str
    version: Version
    aggregations: _containers.RepeatedCompositeFieldContainer[Function]
    group_by: _containers.RepeatedScalarFieldContainer[str]
    filters: _containers.RepeatedCompositeFieldContainer[Filter]
    ranking: Ranking
    offset: _duration_pb2.Duration
    inputs: _containers.RepeatedCompositeFieldContainer[Input]
    name: str
    expression: str
    operation: Operation
    def __init__(self, window: _Optional[_Union[Window, _Mapping]] = ..., ref_id: _Optional[str] = ..., source_kind: _Optional[_Union[Kind, str]] = ..., definition_id: _Optional[str] = ..., version: _Optional[_Union[Version, _Mapping]] = ..., aggregations: _Optional[_Iterable[_Union[Function, _Mapping]]] = ..., group_by: _Optional[_Iterable[str]] = ..., filters: _Optional[_Iterable[_Union[Filter, _Mapping]]] = ..., ranking: _Optional[_Union[Ranking, _Mapping]] = ..., offset: _Optional[_Union[datetime.timedelta, _duration_pb2.Duration, _Mapping]] = ..., inputs: _Optional[_Iterable[_Union[Input, _Mapping]]] = ..., name: _Optional[str] = ..., expression: _Optional[str] = ..., operation: _Optional[_Union[Operation, _Mapping]] = ...) -> None: ...

class Cell(_message.Message):
    __slots__ = ("value",)
    VALUE_FIELD_NUMBER: _ClassVar[int]
    value: float
    def __init__(self, value: _Optional[float] = ...) -> None: ...

class Field(_message.Message):
    __slots__ = ("name", "type", "values", "labels", "display_name", "unit")
    class Type(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        NUMBER: _ClassVar[Field.Type]
        TIME: _ClassVar[Field.Type]
    NUMBER: Field.Type
    TIME: Field.Type
    class LabelsEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    NAME_FIELD_NUMBER: _ClassVar[int]
    TYPE_FIELD_NUMBER: _ClassVar[int]
    VALUES_FIELD_NUMBER: _ClassVar[int]
    LABELS_FIELD_NUMBER: _ClassVar[int]
    DISPLAY_NAME_FIELD_NUMBER: _ClassVar[int]
    UNIT_FIELD_NUMBER: _ClassVar[int]
    name: str
    type: Field.Type
    values: _containers.RepeatedCompositeFieldContainer[Cell]
    labels: _containers.ScalarMap[str, str]
    display_name: str
    unit: str
    def __init__(self, name: _Optional[str] = ..., type: _Optional[_Union[Field.Type, str]] = ..., values: _Optional[_Iterable[_Union[Cell, _Mapping]]] = ..., labels: _Optional[_Mapping[str, str]] = ..., display_name: _Optional[str] = ..., unit: _Optional[str] = ...) -> None: ...

class FrameEstimate(_message.Message):
    __slots__ = ("bucket", "error", "total")
    BUCKET_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    TOTAL_FIELD_NUMBER: _ClassVar[int]
    bucket: _timestamp_pb2.Timestamp
    error: int
    total: int
    def __init__(self, bucket: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., error: _Optional[int] = ..., total: _Optional[int] = ...) -> None: ...

class Frame(_message.Message):
    __slots__ = ("name", "ref_id", "fields", "length", "notices", "ranking", "estimates", "sampling")
    NAME_FIELD_NUMBER: _ClassVar[int]
    REF_ID_FIELD_NUMBER: _ClassVar[int]
    FIELDS_FIELD_NUMBER: _ClassVar[int]
    LENGTH_FIELD_NUMBER: _ClassVar[int]
    NOTICES_FIELD_NUMBER: _ClassVar[int]
    RANKING_FIELD_NUMBER: _ClassVar[int]
    ESTIMATES_FIELD_NUMBER: _ClassVar[int]
    SAMPLING_FIELD_NUMBER: _ClassVar[int]
    name: str
    ref_id: str
    fields: _containers.RepeatedCompositeFieldContainer[Field]
    length: int
    notices: _containers.RepeatedScalarFieldContainer[str]
    ranking: Ranking
    estimates: _containers.RepeatedCompositeFieldContainer[FrameEstimate]
    sampling: Sampling
    def __init__(self, name: _Optional[str] = ..., ref_id: _Optional[str] = ..., fields: _Optional[_Iterable[_Union[Field, _Mapping]]] = ..., length: _Optional[int] = ..., notices: _Optional[_Iterable[str]] = ..., ranking: _Optional[_Union[Ranking, _Mapping]] = ..., estimates: _Optional[_Iterable[_Union[FrameEstimate, _Mapping]]] = ..., sampling: _Optional[_Union[Sampling, _Mapping]] = ...) -> None: ...
