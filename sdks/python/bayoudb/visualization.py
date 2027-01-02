"""Optional notebook views for materialized query results."""

from decimal import Decimal
from html import escape
from importlib import import_module


def _load(name):
    try:
        return import_module(name)
    except ModuleNotFoundError as error:
        if error.name != name:
            raise
        raise ImportError("Install bayoudb[notebook] for notebook views") from error


def _measurement(series):
    if series.measurement_kind == "percentile":
        level = Decimal(str(series.measurement)) * 100
        return f"p{level.normalize():f}"
    return str(series.measurement) if series.measurement is not None else ""


def _ranked_series(result):
    if result.header.bucket or result._ascending is None:
        return result.series

    def group(series):
        return (
            tuple(sorted(series.labels.items())),
            series.version or 0,
            series.source_version_id or "",
        )

    scores = {
        group(s): s.points[0].value
        for s in result.series
        if s.points
        and (result._percentile is None or s.measurement == result._percentile)
    }

    def order(series):
        key = group(series)
        score = scores.get(key)
        if score is None:
            return (1, 0, key)
        return (0, score if result._ascending else -score, key)

    return sorted(result.series, key=order)


def _title(result, frame):
    operation = result.header.operation
    if operation:
        kind = operation.WhichOneof("operation")
        if kind == "correlation":
            return "Correlation"
        if kind:
            spec = getattr(operation, kind)
            output = spec.Output.Name(spec.output).lower().replace("_", " ")
            return f"{'SLO' if kind == 'slo' else kind.capitalize()} {output}"
    title = result.name or "Equation"
    measurements = frame.measurement.unique()
    if len(measurements) == 1 and measurements[0] not in ("", "derived"):
        title += " " + measurements[0]
    return title


def dataframe(result):
    pd = _load("pandas")
    bucket = result.header.bucket
    labels = sorted(
        set(result._groups) | {key for s in result.series for key in s.labels}
    )
    columns = ["time", "value", "measurement", "version", "series", "segment"]
    columns.extend("label_" + key for key in labels)
    if result._estimates:
        columns.extend(["error", "total"])
    rows = []
    names = set()
    multi_measurement = len({_measurement(s) for s in result.series}) > 1
    multi_version = len({s.version for s in result.series}) > 1
    for series in _ranked_series(result):
        measurement = _measurement(series)
        parts = [f"{key}={value}" for key, value in sorted(series.labels.items())]
        if measurement and (
            multi_measurement or not parts or series.measurement_kind == "top_values"
        ):
            parts.append(measurement)
        if multi_version and series.version is not None:
            parts.append(f"v{series.version}")
        base = ", ".join(parts) or "Value"
        name = base
        suffix = 1
        while name in names:
            suffix += 1
            name = f"{base} ({suffix})"
        names.add(name)
        metadata = {
            "series": name,
            "measurement": measurement,
            "version": series.version,
        }
        metadata.update({"label_" + k: v for k, v in series.labels.items()})
        previous = None
        segment = 0
        sampled = series.sampling and series.sampling.applied
        for point in series.points:
            if point.break_before or (
                bucket
                and previous
                and not sampled
                and point.timestamp - previous > bucket
            ):
                segment += 1
            previous = point.timestamp
            row = dict(
                metadata, time=point.timestamp, value=point.value, segment=segment
            )
            if point.estimate is not None:
                row.update(error=point.estimate.error, total=point.estimate.total)
            rows.append(row)
    if rows:
        frame = pd.DataFrame(rows)
        for key in labels:
            if "label_" + key not in frame:
                frame["label_" + key] = None
        return frame
    frame = pd.DataFrame(columns=columns)
    frame["time"] = pd.to_datetime(frame.time, utc=True)
    return frame


def plot(result, frame):
    alt = _load("altair")
    if result.header.bucket is None:
        raise ValueError(
            "A line chart requires time buckets. Use table() for range queries."
        )
    # Inline only the plotted fields. Explicit data avoids Altair's 5k row
    # transformer limit without changing global settings in the notebook.
    data = frame[["time", "series", "segment", "value"]].copy()
    data["id"], names = _load("pandas").factorize(data.pop("series"))
    legend = alt.InlineData(
        values=[{"id": i, "series": name} for i, name in enumerate(names)]
    )
    data["time"] = data.time.map(lambda t: t.isoformat())
    data["UTC"] = frame.time.map(lambda t: t.strftime("%Y-%m-%d %H:%M:%S"))
    unit = result.header.unit or "Value"
    title = _title(result, frame)
    return (
        alt.Chart(alt.InlineData(values=data.to_dict("records")))
        .transform_lookup(lookup="id", from_=alt.LookupData(legend, "id", ["series"]))
        .mark_line(point=True, strokeWidth=2.4)
        .encode(
            x=alt.X("time:T", title="Time (UTC)", scale=alt.Scale(type="utc")),
            y=alt.Y("value:Q", title=unit),
            color=alt.Color("series:N", legend=alt.Legend(orient="top", title=None)),
            detail="segment:N",
            tooltip=["series:N", "UTC:N", alt.Tooltip("value:Q", title=unit)],
        )
        .properties(title=title, height=290, width="container")
    )


def table(frame):
    mo = _load("marimo")
    return mo.ui.table(frame, selection=None, page_size=8, show_column_summaries=False)


def display(result):
    mo = _load("marimo")
    frame = dataframe(result)
    h = result.header
    if frame.empty:
        view = mo.callout(
            mo.md("No points in this window. Try a wider time range."), kind="info"
        )
    elif h.bucket is not None:
        # Avoid embedding a second, expanded copy of large labels in HTML.
        inspect = (
            mo.md("Use `result.table()` to inspect or download this large result.")
            if frame.memory_usage(deep=True).sum() > 16 * 1024 * 1024
            else mo.accordion({"Inspect or download points": table(frame)})
        )
        view = mo.vstack(
            [
                mo.ui.altair_chart(
                    plot(result, frame), chart_selection=False, legend_selection=False
                ),
                inspect,
            ]
        )
    elif (
        len(frame) == 1
        and len(result.series) == 1
        and not result.series[0].labels
        and "error" not in frame
    ):
        view = mo.stat(
            value=str(frame.value.iloc[0]),
            label=escape(f"{_title(result, frame)} {h.unit or ''}".strip()),
        )
    else:
        unit = f" ({h.unit})" if h.unit else ""
        heading = f"{_title(result, frame)}{unit}"
        while heading in frame.columns and heading != "value":
            heading += " (value)"
        view = table(
            frame.drop(columns=["segment", "series"]).rename(columns={"value": heading})
        )
    bucket = f" · {h.bucket.total_seconds():g} s buckets" if h.bucket else ""
    caption = mo.md(
        f"**{len(frame):,} points**{bucket} · {h.start:%b %d %H:%M:%S} – {h.end:%b %d %H:%M:%S} UTC"
    )
    return mo.vstack([view, caption, *(mo.plain_text(n) for n in h.notices)])
