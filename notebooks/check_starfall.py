"""Run the shipped notebook against a seeded demo without launching a browser."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import marimo as mo
from starfall import app


def check():
    _, initial = app.run()
    assert "catalog" in initial, "Unable to load the demo catalog"
    assert initial["result"].series, "Start just demo with events enabled"
    ranked = initial["ranking"].to_dataframe()
    assert len(ranked) == 5 and ranked.value.is_monotonic_decreasing
    assert "marimo-vega" in mo.as_html(initial["result"]).text
    assert (
        "queue_seconds p95 (Seconds)"
        in mo.as_html(
            initial["ranking"].with_unit(initial["units"]["queue_seconds"])
        ).text
    )
    assert (
        initial["result"]
        .with_unit(initial["units"]["queue_seconds"])
        .plot()
        .to_dict()["encoding"]["y"]["title"]
        == "Seconds"
    )
    assert initial["result"].plot().title == "queue_seconds p95"
    duration = initial["ns"].metric("match_minutes")
    version = initial["catalog"].set_index("Name").loc["match_minutes", "Version"]
    minutes = duration.version(int(version)).avg().group_by("region")
    for source, title in [
        (duration.percentiles(0.99).group_by("region"), "match_minutes p99"),
        (
            duration.percentiles(0.9999999).group_by("region"),
            "match_minutes p99.99999",
        ),
        (minutes, "match_minutes avg"),
        (initial["ns"].equation(minutes / 60), "Equation"),
    ]:
        query = source.during(initial["start"], initial["end"]).bucket(
            initial["bucket"]
        )
        with initial["connect"]() as client:
            result = client.execute(query)
        assert result.plot().title == title, result.plot().title

    _, pc = app.run(
        defs={
            "refresh": SimpleNamespace(value=0),
            "metric": SimpleNamespace(value="Matchmaking p95"),
            "window": SimpleNamespace(value=60),
            "platform": SimpleNamespace(value="pc"),
            **{key: initial[key] for key in ("start", "end", "bucket")},
        }
    )

    def waits(data):
        points = data["result"].to_dataframe()
        return points.loc[points.label_region == "eu-west"].set_index("time").value

    mobile, desktop = waits(initial).align(waits(pc), join="inner")
    assert not mobile.empty and (mobile != desktop).any()
    if (mobile > 15).any():
        assert desktop.max() < 15

    # Drop an intermediate timestamp, then mark an explicit break. Only
    # unsampled charts should infer a gap from the timestamps alone.
    result = initial["result"]
    series = result.series[0]
    first = series.points[0]
    bucket = result.header.bucket
    points = [
        replace(first, timestamp=first.timestamp + i * bucket, break_before=i == 3)
        for i in (0, 2, 3)
    ]
    for sampled, expected in [(False, [0, 1, 2]), (True, [0, 0, 1])]:
        modified = replace(
            series, points=points, sampling=SimpleNamespace(applied=sampled)
        )
        frame = replace(result, series=[modified]).to_dataframe()
        assert frame.segment.tolist() == expected

    for metric, unit in [
        ("Server error rate", "Percent"),
        ("Active players", "Estimated players"),
        ("Net revenue", "USD"),
    ]:
        _, data = app.run(
            defs={
                "refresh": SimpleNamespace(value=0),
                "metric": SimpleNamespace(value=metric),
                "window": SimpleNamespace(value=360),
                "platform": SimpleNamespace(value="All"),
            }
        )
        assert set(data["result"].to_dataframe()["label_region"]) == {
            "eu-west",
            "us-east",
            "ap-south",
        }
        r = data["result"]
        assert r.with_unit(data["units"][r.name]).plot().to_dict()["encoding"]["y"][
            "title"
        ] == (r.header.unit or unit)
        assert data["result"].header.bucket == timedelta(minutes=5)

    end = datetime(2020, 1, 1, tzinfo=UTC)
    _, empty = app.run(
        defs={
            "start": end - timedelta(hours=1),
            "end": end,
            "bucket": timedelta(seconds=30),
        }
    )
    assert not empty["result"].series and not empty["ranking"].series
    assert empty["result"].to_dataframe().label_region.empty
    assert "No points" in mo.as_html(empty["result"]).text
    print("Starfall notebook passed catalog, chart, ranking and empty-window checks.")


if __name__ == "__main__":
    check()
