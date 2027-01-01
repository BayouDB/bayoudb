import asyncio
import os
import grpc
from datetime import datetime, timezone
from bayoudb import QueryClient, AsyncQueryClient, label, QueryError

opts = dict(
    endpoint=os.environ["BAYOU_QUERY_ENDPOINT"],
    api_key=os.environ["BAYOU_QUERY_KEY"],
    tls=False,
)
window = (
    datetime(2026, 1, 1, tzinfo=timezone.utc),
    datetime(2026, 1, 2, tzinfo=timezone.utc),
)
with QueryClient(**opts) as client:
    ns = client.namespace(client.list_namespaces()[0].name)
    a = ns.metric("durations").version(1).sum().where(label("region") == "eu")
    result = client.execute(a.during(*window))
    assert len(result.series[0].points) == 2100
    assert result.series[0].points[0].value == 0.5
    assert (
        client.execute(ns.equation(100 * a / a).during(*window).range())
        .series[0]
        .points[0]
        .value
        == 100
    )
    assert client.execute(ns.trend(a).during(*window)).series[0].points[0].value > 0
    try:
        client.execute(a.during(*window).group_by("missing"))
    except QueryError as e:
        assert e.status == grpc.StatusCode.INVALID_ARGUMENT
        assert e.code == "validation"
        assert e.fields == {"labels": ["missing is not declared by the metric version"]}
    else:
        raise AssertionError("invalid grouping accepted")


async def main():
    async with AsyncQueryClient(**opts) as client:
        series = [
            s
            async for s in client.stream(
                a.during(*window).group_by("region").sample(50)
            )
        ]
        assert series[0].sampling.applied and series[0].labels == {"region": "eu"}

        try:
            await client.execute(a.during(*window).group_by("missing"))
        except QueryError as e:
            assert e.status == grpc.StatusCode.INVALID_ARGUMENT
            assert e.code == "validation"
            assert e.fields == {
                "labels": ["missing is not declared by the metric version"]
            }
        else:
            raise AssertionError("invalid grouping accepted")


asyncio.run(main())
