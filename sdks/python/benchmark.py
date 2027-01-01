"""Bounded bursts against the shared engine fixture. See docs/benchmarks/grpc.md."""

import asyncio
import concurrent.futures
import http.client
import json
import os
import resource
import threading
import time

import grpc
from bayoudb import AsyncIngestClient, BatchOptions, IngestClient
from bayoudb import ingest_pb2 as wire

endpoint = os.environ["BAYOU_TEST_ENDPOINT"]
key = os.environ["BAYOU_TEST_KEY"]
ack = os.getenv("ACK", "committed")
linger = int(os.getenv("LINGER", "5"))
concurrency = int(os.getenv("CONCURRENCY", "4"))
event = {"value": 42.5, "region": "us", "eventName": "checkout"}
auth = "Bearer " + key
clock = time.perf_counter
connections = threading.local()


def measure(name, count, elapsed, cpu_seconds, timings, calls):
    timings.sort()
    print(
        json.dumps(
            {
                "client": name,
                "ack": ack,
                "batch": size,
                "linger": linger,
                "concurrency": concurrency,
                "events": count,
                "events_s": round(count / elapsed),
                "rpc_s": round(calls / elapsed, 2),
                "mean_batch": round(count / calls, 2),
                "cpu_ms": round(1000 * cpu_seconds),
                "peak_rss_kib": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                "latency_ms": [
                    round(timings[int(q * (len(timings) - 1))] * 1000, 2)
                    for q in (0.5, 0.95, 0.99)
                ],
            }
        ),
        flush=True,
    )


def baseline(name, count):
    channel = grpc.insecure_channel(endpoint)
    rpc = channel.unary_unary(
        "/bayou.ingest.v1.IngestService/Publish",
        request_serializer=wire.PublishRequest.SerializeToString,
        response_deserializer=wire.PublishResponse.FromString,
    )

    def send(n):
        data = json.dumps([event] * n, separators=(",", ":")).encode()
        if name == "http":
            if not hasattr(connections, "http"):
                connections.http = http.client.HTTPConnection(endpoint, timeout=30)
            conn = connections.http
            conn.request("POST", "/ingest?ack=" + ack, data, {"Authorization": auth})
            response = conn.getresponse()
            report = json.loads(response.read())
            if (
                response.status != 200
                or report.get("rows") != n
                or report.get("rejected")
                or not report.get("groups")
                or any(
                    not group.get(ack)
                    or group.get("buffered" if ack == "committed" else "committed")
                    for group in report["groups"]
                )
            ):
                raise RuntimeError("unexpected HTTP ingest result")
        else:
            report = rpc(
                wire.PublishRequest(json=data, ack=1 if ack == "committed" else 2),
                metadata=(("authorization", auth),),
                timeout=30,
            )
            expected = (
                wire.DELIVERY_COMMITTED
                if ack == "committed"
                else wire.DELIVERY_BUFFERED
            )
            if report.rows != n or report.delivery != expected or report.rejected:
                raise RuntimeError("unexpected gRPC ingest result")
        return clock() - begin

    with concurrent.futures.ThreadPoolExecutor(concurrency) as workers, channel:
        begin = clock()
        ready = threading.Barrier(concurrency, timeout=30)

        def warm(_):
            ready.wait()
            send(1)

        list(workers.map(warm, range(concurrency)))
        begin, cpu = clock(), time.process_time()
        timings = list(
            workers.map(send, [min(size, count - i) for i in range(0, count, size)])
        )
        measure(
            name,
            count,
            clock() - begin,
            time.process_time() - cpu,
            timings,
            len(timings),
        )


def check_ack(receipt):
    if receipt.status != ack:
        raise RuntimeError(f"expected {ack}, received {receipt.status}")
    return receipt.index == 0


def sync(count, opts):
    with IngestClient(**opts) as client:
        check_ack(client.publish(event).result())
        begin, cpu = clock(), time.process_time()
        timings = []

        recorded = threading.Event()

        def complete(f):
            timings.append(clock() - begin)
            if len(timings) == count:
                recorded.set()

        futures = []
        for _ in range(count):
            future = client.publish(event)
            future.add_done_callback(complete)
            futures.append(future)
        client.flush()
        recorded.wait()
        measure(
            "sync",
            count,
            clock() - begin,
            time.process_time() - cpu,
            timings,
            sum(check_ack(f.result()) for f in futures),
        )


async def aio(count, opts):
    async with AsyncIngestClient(**opts) as client:
        check_ack(await client.publish(event))
        begin, cpu = clock(), time.process_time()
        timings = []
        futures = []
        for _ in range(count):
            future = client.publish(event)
            future.add_done_callback(lambda f: timings.append(clock() - begin))
            futures.append(future)
        await client.flush()
        await asyncio.sleep(0)
        measure(
            "asyncio",
            count,
            clock() - begin,
            time.process_time() - cpu,
            timings,
            sum(check_ack(f.result()) for f in futures),
        )


for size in map(int, os.getenv("BATCHES", "1,100,1000,10000").split(",")):
    count = int(os.getenv("EVENTS", "100" if size == 1 else "10000"))
    opts = {
        "endpoint": endpoint,
        "api_key": key,
        "tls": False,
        "ack": ack,
        "batching": BatchOptions(
            max_events=size, linger_ms=linger, concurrency=concurrency
        ),
    }
    baseline("http", count)
    baseline("grpc", count)
    sync(count, opts)
    asyncio.run(aio(count, opts))
