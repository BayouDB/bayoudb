import marimo

__generated_with = "0.26.1"
app = marimo.App(width="medium", app_title="Starfall Arena · BayouDB")


@app.cell(hide_code=True)
def _(mo):
    mo.md("""
    # Starfall Arena
    **BayouDB · Python query playground**

    Why do mobile players sometimes wait longer for a match? Compare the
    95th percentile across regions, then switch from **mobile** to **pc**.
    Try **Server error rate** over the same window to see if the peaks line up.
    """)


@app.cell(hide_code=True)
def _(mo):
    refresh = mo.ui.button(label="Refresh data", on_click=lambda n: n + 1, value=0)
    metric = mo.ui.dropdown(
        ["Matchmaking p95", "Server error rate", "Active players", "Net revenue"],
        value="Matchmaking p95",
        label="Metric",
    )
    platform = mo.ui.dropdown(
        ["All", "mobile", "pc", "console"], value="mobile", label="Platform"
    )
    window = mo.ui.dropdown(
        {"15 minutes": 15, "1 hour": 60, "6 hours": 360, "24 hours": 1440},
        value="1 hour",
        label="History",
    )
    mo.hstack(
        [metric, platform, window, refresh],
        align="end",
        wrap=True,
        justify="start",
        gap=1,
    )
    return metric, platform, refresh, window


@app.cell(hide_code=True)
def _(result, units):
    result.with_unit(units.get(result.name))


@app.cell(hide_code=True)
def _(mo):
    mo.md("""
    ## Edit the chart query
    Expand the catalog below to find other definitions. Try replacing
    `queue_seconds` with `match_minutes`.
    Run the cell with **Shift+Enter**. The chart above updates automatically.
    """)


@app.cell(hide_code=True)
def _(QueryError, connect, mo, pd, refresh):
    _ = refresh.value
    try:
        with connect() as _client:
            _default = next(
                (_n for _n in _client.list_namespaces() if _n.is_default), None
            )
            mo.stop(
                _default is None,
                mo.md("No default namespace. Check the demo's query key."),
            )
            ns = _client.namespace_by_id(_default.id)
            definitions = _client.list_definitions(_default.id)
    except QueryError as _error:
        mo.stop(
            True,
            mo.callout(
                mo.md(
                    f"Could not read the catalog (`{_error.status.name}`). "
                    "Check that the demo is running. After a restart, relaunch `just demo-notebook`."
                ),
                kind="warn",
            ),
        )

    catalog = pd.DataFrame(
        [
            {
                "Name": _d.name,
                "Kind": "equation"
                if _d.HasField("derived")
                else _d.metric.metric.value_type,
                "Version": _d.current_version,
                "Labels": ", ".join(
                    _l.name
                    for _l in (
                        _d.derived.dimensions
                        if _d.HasField("derived")
                        else _d.metric.metric.labels
                    )
                ),
                "Description": _d.description,
            }
            for _d in definitions
        ]
    )
    mo.accordion(
        {
            f"Explore the catalog · {len(definitions)} definitions in {_default.name}": mo.ui.table(
                catalog, selection=None, page_size=6, show_column_summaries=False
            )
        }
    )
    return catalog, ns


@app.cell
def _(bucket, connect, end, label, metric, ns, platform, start):
    # The SDK builds the request locally. execute() sends it over gRPC.
    source = {
        "Matchmaking p95": ns.metric("queue_seconds").percentiles(0.95),
        "Server error rate": ns.derived("server_error_rate_pct"),
        "Active players": ns.metric("active_players").approx_distinct(),
        "Net revenue": ns.metric("net_revenue_usd").sum(),
    }[metric.value]
    if platform.value != "All":
        source = source.where(label("platform") == platform.value)
    query = source.group_by("region").during(start, end).bucket(bucket)
    with connect() as _client:
        result = _client.execute(query)
    return (result,)


@app.cell(hide_code=True)
def _(mo):
    mo.md("""
    ## Which players waited longest?
    This query ranks region and platform pairs by p95 across the **entire window**.
    It includes all platforms so you can compare the chart with the rest of the
    population. BayouDB merges the underlying distributions before computing p95.

    Edit the Python cell below and run it with **Shift+Enter**. Try `.top(1, percentile=.95)` or change both `.95` values to `.99`.
    """)


@app.cell
def _(connect, end, ns, start):
    slowest = (
        ns.metric("queue_seconds")
        .percentiles(0.95)
        .group_by("region", "platform")
        .during(start, end)
        .range()
        .top(5, percentile=0.95)
    )
    with connect() as _client:
        ranking = _client.execute(slowest)
    return (ranking,)


@app.cell(hide_code=True)
def _(ranking, units):
    ranking.with_unit(units.get(ranking.name))


@app.cell(hide_code=True)
def _():
    units = {
        "queue_seconds": "Seconds",
        "match_minutes": "Minutes",
        "active_players": "Estimated players",
        "net_revenue_usd": "USD",
        "server_error_rate_pct": "Percent",
    }
    return (units,)


@app.cell(hide_code=True)
def _():
    import os
    from datetime import datetime, timedelta, timezone

    import marimo as mo
    import pandas as pd
    from bayoudb import QueryClient, QueryError, label

    return (
        QueryClient,
        QueryError,
        datetime,
        label,
        mo,
        os,
        pd,
        timedelta,
        timezone,
    )


@app.cell(hide_code=True)
def _(QueryClient, mo, os):
    endpoint = os.getenv("BAYOU_QUERY_ENDPOINT", "")
    _host, _, _port = endpoint.partition(":")
    mo.stop(
        _host != "127.0.0.1"
        or not _port.isdecimal()
        or not 0 < int(_port) <= 65535
        or not os.getenv("BAYOU_QUERY_KEY"),
        mo.callout(
            mo.md(
                "Start `just demo`, then run `just demo-notebook` in another terminal."
            ),
            kind="warn",
        ),
    )

    def connect():
        # The demo's plaintext gRPC listener is restricted to loopback.
        return QueryClient(
            endpoint, os.environ["BAYOU_QUERY_KEY"], tls=False, timeout=10
        )

    return (connect,)


@app.cell(hide_code=True)
def _(datetime, refresh, timedelta, timezone, window):
    # Freeze the same UTC window for both queries until you refresh.
    _ = refresh.value
    bucket = timedelta(seconds=30 if window.value <= 60 else 300)
    _now = datetime.now(timezone.utc)
    end = datetime.fromtimestamp(
        int(_now.timestamp()) // bucket.seconds * bucket.seconds, timezone.utc
    )
    start = end - timedelta(minutes=window.value)
    return bucket, end, start


if __name__ == "__main__":
    app.run()
