from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest
from bayoudb.query import Point, QueryHeader, QueryResult, Series

mo = pytest.importorskip("marimo")
pytest.importorskip("altair")
pytest.importorskip("pandas")


@pytest.fixture
def result():
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    header = QueryHeader(
        "ns",
        "id",
        "metric",
        start,
        start + timedelta(days=1),
        "series",
        timedelta(seconds=1),
        "ms",
        ("example notice",),
        None,
    )
    series = Series(
        {"time": "west"},
        [Point(start, 5.5, False, None)],
        0.99,
        "percentile",
        1,
        None,
        None,
    )
    return QueryResult(header, [series], "latency")


def test_series(result):
    s = result.series[0]
    multi = replace(
        result, series=[s, replace(s, measurement=0.95), replace(s, version=2)]
    )
    frame = multi.to_dataframe()
    assert frame.series.nunique() == 3
    assert frame.label_time.tolist() == ["west"] * 3
    assert str(frame.time.dt.tz) == "UTC"
    assert "example notice" in mo.as_html(multi).text
    assert "marimo-table" in mo.as_html(multi.table()).text
    assert "No points" in mo.as_html(replace(result, series=[])).text
    assert result.plot().title == "latency p99"


def test_range(result):
    grouped = replace(
        result, header=replace(result.header, time_mode="range", bucket=None)
    )
    assert "marimo-table" in mo.as_html(grouped).text
    with pytest.raises(ValueError, match="time buckets"):
        grouped.plot()
    stat = replace(grouped, series=[replace(grouped.series[0], labels={})])
    assert "marimo-stat" in mo.as_html(stat).text


def test_large_chart(result):
    s = result.series[0]
    points = [
        replace(s.points[0], timestamp=result.header.start + timedelta(seconds=i))
        for i in range(5001)
    ]
    chart = replace(result, series=[replace(s, points=points)]).plot()
    assert len(chart.data.values) == 5001
    chart.to_dict()


@pytest.mark.parametrize("ascending,order", [(True, "cabd"), (False, "bdac")])
def test_ranked_groups(result, ascending, order):
    items = []
    for level in (0.5, 0.95):
        for label, score in zip("dcba", [5, 1, 5, 3], strict=True):
            s = result.series[0]
            items.append(
                replace(
                    s,
                    labels={"region": label},
                    measurement=level,
                    points=[replace(s.points[0], value=score if level == 0.95 else 0)],
                )
            )
    r = replace(
        result,
        header=replace(result.header, time_mode="range", bucket=None),
        series=items,
        _ascending=ascending,
        _percentile=0.95,
    )
    assert r.to_dataframe().label_region.tolist() == [
        k for k in order for _ in range(2)
    ]


def test_analysis(result):
    from bayoudb import query_pb2 as p

    trend = p.Operation(trend=p.Trend(output=p.Trend.LINE))
    r = replace(result, name="", header=replace(result.header, operation=trend))
    assert r.plot().title == "Trend line"
    correlation = p.Operation(correlation=p.Empty())
    stat = replace(
        r,
        series=[replace(result.series[0], labels={})],
        header=replace(r.header, bucket=None, unit=None, operation=correlation),
    )
    assert "Correlation" in mo.as_html(stat).text


def test_compact_labels(result):
    s = result.series[0]
    long = replace(s, labels={"key": "x" * 10000}, points=s.points * 100)
    spec = replace(result, series=[long, long]).plot().to_json()
    assert spec.count("x" * 10000) == 2


def test_empty_estimates_and_heading_collision(result):
    from bayoudb import query_pb2 as p
    from bayoudb.query import Namespace

    query = Namespace("ns").metric("time").top_values(5).group_by("region")
    frame = QueryResult._from_query(p.Header(), [], query).to_dataframe()
    assert (frame.value - frame.error).empty
    assert frame.total.empty and frame.label_region.empty
    assert "error" not in replace(result, series=[]).to_dataframe()
    grouped = replace(
        result,
        name="time",
        header=replace(result.header, time_mode="range", bucket=None, unit=None),
        series=[result.series[0], replace(result.series[0], measurement=0.95)],
    )
    assert "time (value)" in mo.as_html(grouped).text
