import asyncio
import concurrent.futures
import json
import os
from pathlib import Path

import pytest
from bayoudb import AsyncIngestClient, BatchOptions, IngestClient, DeliveryError, QueueFull
from bayoudb import ingest_pb2 as wire
from bayoudb.client import _receipts

fixture = json.loads(
    Path(__file__).resolve().parents[1].joinpath("conformance.json").read_text()
)
live = pytest.mark.skipif(
    "BAYOU_TEST_ENDPOINT" not in os.environ, reason="use sdks/run.py"
)
config = {
    "endpoint": os.getenv("BAYOU_TEST_ENDPOINT"),
    "api_key": os.getenv("BAYOU_TEST_KEY"),
    "tls": False,
}


def test_partial():
    report = wire.PublishResponse(accepted=2)
    report.groups.add(event_indices=[0], committed=True)
    report.groups.add(event_indices=[0, 1], retryable=True)
    report.retry.event_indices.append(0)
    report.retry.note = "duplicates possible"
    a, b = _receipts(report, 2)
    assert a.status == "partial" and a.retry_note == "duplicates possible"
    assert b.status == "failed" and not b.retry_note


def test_reject_invalid_configuration():
    with pytest.raises(ValueError):
        BatchOptions(max_events=10001)


@live
def test_sync():
    with IngestClient(
        **config, batching=BatchOptions(max_events=3, linger_ms=1000), compression=True
    ) as client:
        futures = client.publish_many(fixture["events"])
        with pytest.raises(DeliveryError) as err:
            client.flush(5)
        assert err.value.count == 1
        results = [f.result() for f in futures]
        assert [r.status for r in results] == fixture["statuses"]
        assert [r.index for r in results] == fixture["indices"]
        assert results[2].code == "numeric_out_of_range"
    with pytest.raises(RuntimeError):
        client.publish({})


@live
def test_async():
    async def run():
        async with AsyncIngestClient(
            **config, ack="buffered", batching=BatchOptions(queue_events=1)
        ) as client:
            event = {"value": 1}
            future = client.publish(event)
            event.clear()
            with pytest.raises(QueueFull):
                client.publish({})
            other = await asyncio.wait_for(client.publish_wait(event), 5)
            assert (await future).status == "buffered"
            assert other.status == "nothing_to_write"
            with pytest.raises(ValueError):
                client.publish({"v": float("nan")})
            r = client.publish({})
            r.cancel()
            await client.flush(5)

    asyncio.run(run())


@live
def test_byte_limit_and_close():
    with IngestClient(**config, batching=BatchOptions(max_bytes=6, linger_ms=1000)) as client:
        futures = client.publish_many([{}, {}, {"value": 2}])
    assert [f.result().index for f in futures] == [0, 0, 0]


def test_shutdown_deadline():
    client = IngestClient(
        "127.0.0.1:1", "byu_test", tls=False, batching=BatchOptions(linger_ms=60000)
    )
    receipt = client.publish({})
    with pytest.raises(asyncio.TimeoutError):
        client.close(timeout=0)
    assert receipt.result().status == "unknown"


def test_order_capacity_and_deadline(monkeypatch):
    async def run():
        from types import SimpleNamespace

        import bayoudb.client as module

        clock = [0.0]
        monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        batches = []
        gate = asyncio.Event()

        async def rpc(request, **kwargs):
            body = json.loads(request.json)
            entries = body if isinstance(body, list) else [body]
            batches.append(entries)
            if entries[0]["id"] == 0:
                await gate.wait()
            return wire.PublishResponse(accepted=len(entries))

        async with AsyncIngestClient(
            "localhost:1",
            "key",
            tls=False,
            batching=BatchOptions(queue_events=4, max_events=2, linger_ms=10),
        ) as client:
            client._publisher.rpc = rpc
            with pytest.raises(QueueFull):
                client.publish_many([{}] * 5)
            a = client.publish({"id": 0})
            clock[0] = 0.009
            b = client.publish({"id": 1})
            c = client.publish({"id": 2})
            clock[0] = 0.020
            d = client.publish({"id": 3})
            assert (await asyncio.wait_for(c, 1)).index == 0
            assert not a.done()
            gate.set()
            await client.flush(1)
            assert [f.result().index for f in [a, b, c, d]] == [0, 1, 0, 0]
            assert [[e["id"] for e in batch] for batch in batches] == [[0, 1], [2], [3]]

    asyncio.run(run())


def test_flush_excludes_later_failures():
    async def run():
        started = asyncio.Event()
        gate = asyncio.Event()

        async def rpc(request, **kwargs):
            if started.is_set():
                raise ValueError("lost")
            started.set()
            await gate.wait()
            return wire.PublishResponse(accepted=1)

        async with AsyncIngestClient(
            "localhost:1",
            "key",
            tls=False,
            batching=BatchOptions(linger_ms=60000, max_events=2),
        ) as c:
            c._publisher.rpc = rpc
            c.publish({})
            barrier = asyncio.create_task(c.flush())
            await started.wait()
            await c.publish_many([{}, {}])
            gate.set()
            await barrier
            with pytest.raises(DeliveryError) as error:
                await c.flush()
            assert error.value.count == 2

    asyncio.run(run())


def test_callback_cannot_wait_for_capacity(monkeypatch):
    async def rpc(request, **kwargs):
        return wire.PublishResponse(accepted=2)

    with IngestClient(
        "localhost:1",
        "key",
        tls=False,
        batching=BatchOptions(linger_ms=60000, queue_bytes=7),
    ) as c:
        c._publisher.rpc = rpc
        first, second = c.publish_many([{}, {}])
        blocked = []

        def callback(_):
            try:
                c.publish_wait({"x": 1})
            except QueueFull:
                blocked.append("rejected")

        first.add_done_callback(callback)

        # Detect an attempted blocking wait without hanging the worker.
        wait = c._publisher.lock.wait

        def forbidden(timeout=None):
            if timeout is not None:
                return wait(timeout)
            blocked.append("blocked")
            raise QueueFull()

        monkeypatch.setattr(c._publisher.lock, "wait", forbidden)
        c.flush(2)
        assert blocked == ["rejected"]
        assert second.result().status == "nothing_to_write"


def test_close_interrupts_concurrent_flush():
    import threading
    from concurrent.futures import ThreadPoolExecutor

    started = threading.Event()

    async def rpc(request, **kwargs):
        started.set()
        await asyncio.sleep(0.5)
        return wire.PublishResponse(accepted=1)

    c = IngestClient("localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000))
    c._publisher.rpc = rpc
    receipt = c.publish({})
    with ThreadPoolExecutor(1) as pool:
        flush = pool.submit(c.flush)
        assert started.wait(2)
        with pytest.raises(asyncio.TimeoutError):
            c.close(timeout=0.01)
        assert receipt.result().status == "unknown"
        with pytest.raises(DeliveryError):
            flush.result(timeout=1)


def test_receipt_wait_in_callback():
    async def rpc(request, **kwargs):
        return wire.PublishResponse(accepted=2)

    with IngestClient(
        "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
    ) as c:
        c._publisher.rpc = rpc
        first, second = c.publish_many([{}, {}])
        errors = []

        def callback(_):
            for method in (second.result, second.exception):
                try:
                    method(timeout=0.05)
                except (RuntimeError, concurrent.futures.TimeoutError) as exc:
                    errors.append(type(exc))

        first.add_done_callback(callback)
        c.flush(2)
        assert second.result().status == "nothing_to_write"
        assert errors == [RuntimeError, RuntimeError]


@live
def test_invalid_key():
    with IngestClient(**{**config, "api_key": "byu_invalid"}) as c:
        receipt = c.publish({}).result(timeout=5)
        assert receipt.status == "rejected"
        assert receipt.code == "invalid_api_key"
        with pytest.raises(DeliveryError):
            c.flush()


def test_resource_limits():
    import grpc

    async def rpc(request, **kwargs):
        code = "body_too_large" if b"large" in request.json else "transport capacity"
        raise grpc.aio.AioRpcError(
            grpc.StatusCode.RESOURCE_EXHAUSTED,
            grpc.aio.Metadata(),
            grpc.aio.Metadata(),
            code,
        )

    with IngestClient(
        "localhost:1", "key", tls=False, batching=BatchOptions(max_events=1)
    ) as c:
        c._publisher.rpc = rpc
        results = c.publish_many([{"large": True}, {}])
        with pytest.raises(DeliveryError) as error:
            c.flush()
        assert error.value.count == 2
        assert [r.result().status for r in results] == ["rejected", "unknown"]


def test_async_close_waiter_timeout_leaves_owner_running():
    async def run():
        started = asyncio.Event()
        gate = asyncio.Event()

        async def rpc(request, **kwargs):
            started.set()
            await gate.wait()
            return wire.PublishResponse(accepted=1)

        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
        )
        c._publisher.rpc = rpc
        receipt = c.publish({})
        owner = asyncio.create_task(c.close())
        await started.wait()
        with pytest.raises(asyncio.TimeoutError):
            await c.close(0.01)
        gate.set()
        await owner
        assert (await receipt).status == "nothing_to_write"

    asyncio.run(run())


def test_zero_timeout_checks_completed_work():
    async def rpc(request, **kwargs):
        raise ValueError("lost")

    client = IngestClient("localhost:1", "key", tls=False)
    client._publisher.rpc = rpc
    try:
        client.flush(0)
        assert client.publish({}).result(timeout=2).status == "unknown"
    finally:
        with pytest.raises(DeliveryError):
            client.close(0)


@live
def test_tls():
    endpoint = os.environ["BAYOU_TEST_TLS"]
    ca = Path(os.environ["BAYOU_TEST_CA"]).read_bytes()
    with IngestClient(endpoint, config["api_key"], ca_certificates=ca) as client:
        assert client.publish({"value": 5}).result(timeout=5).status == "committed"
    with IngestClient(endpoint, config["api_key"], timeout=2) as client:
        assert client.publish({}).result(timeout=5).status == "unknown"
        with pytest.raises(DeliveryError):
            client.flush()


def test_sync_flush_captures_before_scheduling(monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    scheduled = threading.Event()
    resume = threading.Event()

    def schedule(window, deadline):
        scheduled.set()
        resume.wait(3)
        return original(window, deadline)

    async def rpc(request, **kwargs):
        if b"later" in request.json:
            raise ValueError("later")
        return wire.PublishResponse(accepted=1)

    with IngestClient(
        "localhost:1",
        "key",
        tls=False,
        batching=BatchOptions(linger_ms=60000, max_events=1),
    ) as c:
        c._publisher.rpc = rpc
        c.publish({})
        original = c._publisher.wait_sync
        monkeypatch.setattr(c._publisher, "wait_sync", schedule)
        with ThreadPoolExecutor(1) as pool:
            flush = pool.submit(c.flush)
            assert scheduled.wait(2)
            try:
                assert c.publish({"later": True}).result(2).status == "unknown"
            finally:
                resume.set()
            flush.result(2)
            with pytest.raises(DeliveryError):
                c.flush()


def test_unwritable_rows():
    async def rpc(request, **kwargs):
        report = wire.PublishResponse(accepted=2)
        report.groups.add(committed=True, event_indices=[1])
        for i in range(2):
            report.unwritable_rows.add(
                event_index=i, code="too_large", message="row too large"
            )
        return report

    with IngestClient(
        "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
    ) as c:
        c._publisher.rpc = rpc
        receipts = c.publish_many([{}, {}])
        with pytest.raises(DeliveryError) as err:
            c.flush()
        assert err.value.count == 2
        assert [f.result().status for f in receipts] == ["failed", "partial"]
        for i, f in enumerate(receipts):
            (row,) = f.result().unwritable_rows
            assert (row.event_index, row.code, row.message) == (
                i,
                "too_large",
                "row too large",
            )


def test_tls_requires_explicit_boolean():
    for tls in (None, "", 0, "false"):
        with (
            pytest.raises(TypeError, match="tls"),
            IngestClient("localhost:1", "key", tls=tls),
        ):
            pass


def test_async_wait_snapshots_at_submission():
    async def run():
        sent = []

        async def rpc(request, **kwargs):
            sent.append(json.loads(request.json))
            return wire.PublishResponse(accepted=1)

        async with AsyncIngestClient(
            "localhost:1",
            "key",
            tls=False,
            batching=BatchOptions(queue_events=1, max_events=1),
        ) as c:
            c._publisher.rpc = rpc
            event = {}
            tasks = []
            for i in range(3):
                event["id"] = i
                tasks.append(asyncio.create_task(c.publish_wait(event)))
            event.clear()
            await asyncio.gather(*tasks)
            assert sorted(e.get("id", -1) for e in sent) == [0, 1, 2]

    asyncio.run(run())


def test_cancelled_flush_transfers_failure_to_concurrent_close():
    async def run():
        started = asyncio.Event()
        gate = asyncio.Event()

        async def rpc(request, **kwargs):
            started.set()
            await gate.wait()
            raise ValueError("lost")

        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
        )
        c._publisher.rpc = rpc
        receipt = c.publish({})
        flush = asyncio.create_task(c.flush())
        await started.wait()
        close = asyncio.create_task(c.close())
        gate.set()
        asyncio.get_running_loop().call_soon(flush.cancel)
        with pytest.raises(asyncio.CancelledError):
            await flush
        assert (await receipt).status == "unknown"
        with pytest.raises(DeliveryError) as err:
            await close
        assert err.value.count == 1

    asyncio.run(run())


def test_busy_worker_cannot_extend_sync_deadlines():
    import threading
    import time

    client = IngestClient(
        "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
    )
    busy = threading.Event()
    release = threading.Event()

    def hold():
        busy.set()
        release.wait(1)

    client._publisher.loop.call_soon_threadsafe(hold)
    assert busy.wait(2)
    receipts = client.publish_many([{}, {}])
    begin = time.monotonic()
    try:
        with pytest.raises(asyncio.TimeoutError):
            client.flush(0.02)
        with pytest.raises(asyncio.TimeoutError):
            client.close(0.02)
        assert time.monotonic() - begin < 0.5
        assert [f.result(0.5).index for f in receipts] == [0, 1]
    finally:
        release.set()
        client._thread.join(2)
    assert not client._thread.is_alive()


def test_close_waits_for_owner_result_after_worker_exits(monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    c = IngestClient("localhost:1", "key", tls=False)

    async def fail(*args, **kwargs):
        raise ValueError("lost")

    c._publisher.rpc = fail
    c.publish({}).result(2)
    joined = threading.Event()
    release = threading.Event()
    join = c._thread.join

    def pause(timeout):
        join(timeout)
        joined.set()
        release.wait(2)

    monkeypatch.setattr(c._thread, "join", pause)
    with ThreadPoolExecutor(1) as pool:
        owner = pool.submit(c.close)
        assert joined.wait(2)
        try:
            with pytest.raises(asyncio.TimeoutError):
                c.close(0.01)
        finally:
            release.set()
        with pytest.raises(DeliveryError):
            owner.result(2)
        with pytest.raises(DeliveryError):
            c.close(0)


def test_deadline_includes_admission_lock():
    import threading

    c = IngestClient("localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000))
    receipt = c.publish({})
    busy = threading.Event()
    release = threading.Event()

    def hold():
        with c._publisher.lock:
            busy.set()
            release.wait(1)

    worker = threading.Thread(target=hold)
    worker.start()
    assert busy.wait(2)
    try:
        with pytest.raises(asyncio.TimeoutError):
            c.flush(0.01)
        with pytest.raises(asyncio.TimeoutError):
            c.close(0.01)
        with pytest.raises(asyncio.TimeoutError):
            c.close(0)
        assert not receipt.done()
        assert worker.is_alive()
    finally:
        release.set()
        worker.join()
    assert receipt.result(2).status == "unknown"
    c._thread.join(2)
    assert not c._thread.is_alive()


@live
def test_rpc_deadline_frees_capacity():
    ca = Path(os.environ["BAYOU_TEST_CA"])
    with IngestClient(
        os.environ["BAYOU_TEST_TLS"],
        config["api_key"],
        ca_certificates=ca.read_bytes(),
        timeout=0.5,
        batching=BatchOptions(queue_events=1, max_events=1),
    ) as c:
        assert c.publish({}).result(3).status == "nothing_to_write"
        receipt = c.publish({"stall_rpc": True}).result(3)
        assert ca.with_name("stalled").exists()
        assert receipt.status == "unknown"
        assert c.publish({}).result(3).status == "nothing_to_write"
        with pytest.raises(DeliveryError) as error:
            c.flush()
        assert error.value.count == 1


def test_interrupted_flush_transfers_failures(monkeypatch):
    async def fail(*args, **kwargs):
        raise ValueError("lost")

    def interrupt(timeout):
        raise KeyboardInterrupt

    c = IngestClient("localhost:1", "key", tls=False, batching=BatchOptions(max_events=1))
    c._publisher.rpc = fail
    assert c.publish({}).result(2).status == "unknown"
    monkeypatch.setattr(c._publisher.current.ready, "wait", interrupt)
    with pytest.raises(KeyboardInterrupt):
        c.flush()
    with pytest.raises(DeliveryError) as err:
        c.close(1)
    assert err.value.count == 1


def test_one_rpc_slot_serializes_batches():
    async def run():
        started = asyncio.Event()
        gate = asyncio.Event()
        sent = []

        async def rpc(request, **kwargs):
            sent.append(json.loads(request.json)["id"])
            started.set()
            await gate.wait()
            return wire.PublishResponse(accepted=1)

        async with AsyncIngestClient(
            "localhost:1",
            "key",
            tls=False,
            batching=BatchOptions(max_events=1, concurrency=1),
        ) as c:
            c._publisher.rpc = rpc
            receipts = c.publish_many([{"id": 1}, {"id": 2}])
            try:
                await asyncio.wait_for(started.wait(), 1)
                await asyncio.sleep(0)
                assert sent == [1]
            finally:
                gate.set()
            assert [r.status for r in await receipts] == ["nothing_to_write"] * 2
            assert sent == [1, 2]

    asyncio.run(run())


def test_invalid_timeout_does_not_claim_shutdown():
    import threading

    c = IngestClient("localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000))

    async def rpc(*args, **kwargs):
        return wire.PublishResponse(accepted=1)

    c._publisher.rpc = rpc
    receipt = c.publish({})
    for invalid in (float("inf"), threading.TIMEOUT_MAX * 2, float("nan"), -1):
        with pytest.raises(ValueError):
            c.close(invalid)
        with pytest.raises(ValueError):
            c.flush(invalid)
    c.close(2)
    assert receipt.result().status == "nothing_to_write"


@pytest.mark.parametrize("before_start", [False, True])
def test_cancelled_send_settles_receipts(before_start):
    async def run():
        started = asyncio.Event()

        async def rpc(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()

        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(max_events=2)
        )
        p = c._publisher
        p.rpc = rpc
        receipts = c.publish_many([{}, {}])
        if before_start:
            p._pump()
        else:
            await started.wait()
        (task,) = p.tasks
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert not p.pending
        with pytest.raises(DeliveryError) as error:
            await c.close(1)
        assert error.value.count == 2
        assert [(r.index, r.status) for r in await receipts] == [
            (0, "unknown"),
            (1, "unknown"),
        ]

    asyncio.run(run())


@pytest.mark.parametrize("closing", [False, True])
def test_blocking_admission_wakes_on_delivery_and_close(monkeypatch, closing):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    waiting = threading.Event()
    release = asyncio.Event()

    async def rpc(*args, **kwargs):
        await release.wait()
        return wire.PublishResponse(accepted=1)

    c = IngestClient(
        "localhost:1",
        "key",
        tls=False,
        batching=BatchOptions(queue_events=1, max_events=1),
    )
    c._publisher.rpc = rpc
    wait = c._publisher.lock.wait

    def signal(*args):
        waiting.set()
        return wait(*args)

    monkeypatch.setattr(c._publisher.lock, "wait", signal)
    first = c.publish({})
    with ThreadPoolExecutor(1) as pool:
        second = pool.submit(c.publish_wait, {})
        try:
            assert waiting.wait(2)
            assert not second.done()
            if closing:
                with pytest.raises(asyncio.TimeoutError):
                    c.close(0)
                with pytest.raises(RuntimeError, match="closed"):
                    second.result(2)
                assert first.result(2).status == "unknown"
            else:
                c._publisher.loop.call_soon_threadsafe(release.set)
                assert first.result(2).status == "nothing_to_write"
                assert second.result(2).result(2).status == "nothing_to_write"
        finally:
            if not closing:
                c.close(2)


def test_shutdown_cleanup_runs_outside_expired_deadline(monkeypatch):
    import threading

    c = IngestClient("localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000))

    async def stall(*args, **kwargs):
        await asyncio.Event().wait()

    c._publisher.rpc = stall
    original = c._publisher.abort_pending
    threads = []

    def record():
        threads.append(threading.current_thread())
        original()

    monkeypatch.setattr(c._publisher, "abort_pending", record)
    receipts = c.publish_many([{}] * 20000)
    pumped = threading.Event()
    c._publisher.loop.call_soon_threadsafe(pumped.set)
    assert pumped.wait(2)
    with pytest.raises(asyncio.TimeoutError):
        c.close(0)
    assert receipts[-1].result(5).status == "unknown"
    assert threading.current_thread() not in threads
    assert all(f.result(2).index == i % 1000 for i, f in enumerate(receipts))


def test_bulk_capacity_includes_inflight_bytes():
    async def run():
        started = asyncio.Event()
        gate = asyncio.Event()
        sent = []

        async def rpc(request, **kwargs):
            sent.append(json.loads(request.json))
            started.set()
            await gate.wait()
            return wire.PublishResponse(accepted=1)

        async with AsyncIngestClient(
            "localhost:1",
            "key",
            tls=False,
            batching=BatchOptions(queue_bytes=4, max_events=1),
        ) as client:
            client._publisher.rpc = rpc
            first = client.publish({})
            try:
                await asyncio.wait_for(started.wait(), 2)
                with pytest.raises(QueueFull):
                    client.publish_many([{}, {}])
            finally:
                gate.set()
            await first
            await client.publish_many([{}, {}])
        assert sent == [{}, {}, {}]

    asyncio.run(run())


def test_async_close_uses_original_deadline(monkeypatch):
    from types import SimpleNamespace

    import bayoudb.client as module

    async def run():
        started = asyncio.Event()
        clock = [0]
        monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))

        async def stall(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()

        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(max_events=1)
        )
        c._publisher.rpc = stall
        receipt = c.publish({})
        await started.wait()
        owner = asyncio.create_task(c.close(30))
        asyncio.get_running_loop().call_soon(clock.__setitem__, 0, 31)
        done, _ = await asyncio.wait([owner], timeout=1)
        assert owner in done
        with pytest.raises(asyncio.TimeoutError):
            await owner
        assert (await asyncio.wait_for(receipt, 1)).status == "unknown"
        await c._publisher.cleanup

    asyncio.run(run())


def test_expired_close_skips_scheduled_but_undispatched_rpc():
    import threading

    c = IngestClient("localhost:1", "key", tls=False, batching=BatchOptions(max_events=1))
    ready = threading.Event()
    resume = threading.Event()
    dispatched = threading.Event()
    send = c._publisher._send

    async def pause(batch):
        ready.set()
        resume.wait(5)
        await send(batch)

    async def rpc(*args, **kwargs):
        dispatched.set()
        return wire.PublishResponse(accepted=1)

    c._publisher._send = pause
    c._publisher.rpc = rpc
    receipt = c.publish({})
    try:
        assert ready.wait(2)
        with pytest.raises(asyncio.TimeoutError):
            c.close(0)
        assert receipt.result(2).status == "unknown"
    finally:
        resume.set()
        c._thread.join(2)
    assert not c._thread.is_alive()
    assert not dispatched.is_set()


@pytest.mark.parametrize("already_done", [False, True])
def test_async_close_zero_checks_before_ready_rpc_resumes(already_done):
    async def run():
        started = asyncio.Event()
        gate = asyncio.Event()

        async def rpc(*args, **kwargs):
            started.set()
            await gate.wait()
            return wire.PublishResponse(accepted=1)

        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(max_events=1)
        )
        c._publisher.rpc = rpc
        receipt = c.publish({})
        await started.wait()
        gate.set()
        if already_done:
            assert (await receipt).status == "nothing_to_write"
            await c.close(0)
        else:
            with pytest.raises(asyncio.TimeoutError):
                await c.close(0)
            with pytest.raises(asyncio.TimeoutError):
                await c.close()
            assert (await receipt).status == "unknown"
            await c._publisher.cleanup

    asyncio.run(run())


@pytest.mark.parametrize("resume_at", [1, 31])
def test_rpc_resuming_before_shutdown_task_observes_close_deadline(
    monkeypatch, resume_at
):
    from types import SimpleNamespace

    import bayoudb.client as module

    async def run():
        clock = [0]
        monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        started = asyncio.Event()
        gate = asyncio.Event()

        async def rpc(*args, **kwargs):
            started.set()
            await gate.wait()
            return wire.PublishResponse(accepted=1)

        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(max_events=1)
        )
        c._publisher.rpc = rpc
        receipt = c.publish({})
        await started.wait()
        asyncio.get_running_loop().call_soon(clock.__setitem__, 0, resume_at)
        gate.set()
        if resume_at < 30:
            await c.close(30)
            assert (await receipt).status == "nothing_to_write"
        else:
            with pytest.raises(asyncio.TimeoutError):
                await c.close(30)
            assert (await receipt).status == "unknown"
            await c._publisher.cleanup

    asyncio.run(run())


def test_sync_late_failure_transfers_before_wait(monkeypatch):
    from types import SimpleNamespace

    import bayoudb.client as module

    clock = [0]
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    with IngestClient(
        "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
    ) as c:
        gate = asyncio.Event()

        async def fail(*args, **kwargs):
            await gate.wait()
            raise ValueError("lost")

        c._publisher.rpc = fail
        receipt = c.publish({})
        wait = c._publisher.wait_sync

        def delayed(window, deadline):
            clock[0] = 31
            c._publisher.loop.call_soon_threadsafe(gate.set)
            assert receipt.result(2).status == "unknown"
            wait(window, deadline)

        with monkeypatch.context() as patch:
            patch.setattr(c._publisher, "wait_sync", delayed)
            with pytest.raises(asyncio.TimeoutError):
                c.flush(30)
        with pytest.raises(DeliveryError):
            c.flush(0)


def test_bulk_serialization_failure_admits_no_prefix():
    sent = []

    async def rpc(request, **kwargs):
        sent.append(json.loads(request.json))
        return wire.PublishResponse(accepted=1)

    with IngestClient(
        "localhost:1", "key", tls=False, batching=BatchOptions(max_events=1)
    ) as c:
        c._publisher.rpc = rpc
        with pytest.raises(ValueError):
            c.publish_many([{}, {"value": float("nan")}])
        c.flush(2)
        assert not sent
        c.publish_many([{}])
    assert sent == [{}]


@pytest.mark.parametrize("closing", [True, False])
def test_deadline_during_request_construction(monkeypatch, closing):
    from types import SimpleNamespace

    import bayoudb.client as module

    async def run():
        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
        )
        clock = [0]
        calls = []
        constructor = wire.PublishRequest

        def build(**kwargs):
            clock[0] = 31
            return constructor(**kwargs)

        async def rpc(request, **kwargs):
            calls.append(request)
            return wire.PublishResponse(accepted=1)

        c._publisher.rpc = rpc
        monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        monkeypatch.setattr(wire, "PublishRequest", build)
        pending = c.publish({})
        with pytest.raises(asyncio.TimeoutError):
            await (c.close(0.05) if closing else c.flush(0.05))
        if closing:
            assert (await pending).status == "unknown"
            assert not calls
            await c._publisher.cleanup
        else:
            assert (await pending).status == "nothing_to_write"
            assert len(calls) == 1
            await c.close()

    asyncio.run(run())


def test_rejected_bulk_skips_receipt_allocation(monkeypatch):
    c = IngestClient(
        "localhost:1",
        "key",
        tls=False,
        batching=BatchOptions(queue_events=1, linger_ms=60000),
    )

    async def rpc(*args, **kwargs):
        return wire.PublishResponse(accepted=1)

    c._publisher.rpc = rpc
    c.publish({})
    monkeypatch.setattr(
        c._publisher, "_future", lambda sync: pytest.fail("allocated receipt")
    )
    with pytest.raises(QueueFull):
        c.publish_many([{}])
    c.close(2)
    with pytest.raises(RuntimeError, match="closed"):
        c.publish_many([{}])


def test_shutdown_deadline_between_receipt_callbacks(monkeypatch):
    from types import SimpleNamespace

    import bayoudb.client as module

    clock = [0]
    monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    c = IngestClient("localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000))

    async def rpc(*args, **kwargs):
        return wire.PublishResponse(accepted=2)

    c._publisher.rpc = rpc
    first, second = c.publish_many([{}, {}])
    first.add_done_callback(lambda _: clock.__setitem__(0, 1))
    with pytest.raises(asyncio.TimeoutError):
        c.close(0.1)
    assert first.result(2).status == "nothing_to_write"
    assert second.result(2).status == "unknown"


def test_zero_timeout_close_during_ownership_initialization():
    c = IngestClient("localhost:1", "key", tls=False)
    with concurrent.futures.ThreadPoolExecutor(1) as pool, c._closing:
        attempt = pool.submit(c.close, 0)
        done, _ = concurrent.futures.wait([attempt], timeout=1)
        assert attempt in done
        with pytest.raises(asyncio.TimeoutError):
            attempt.result()
        assert c._shutdown is None
    c.close(2)


def test_async_shutdown_cancels_active_linger_timer():
    async def run():
        c = AsyncIngestClient(
            "localhost:1", "key", tls=False, batching=BatchOptions(linger_ms=60000)
        )
        receipt = c.publish({})
        await asyncio.sleep(0)
        timer = c._publisher.timer
        assert timer and not timer.cancelled()
        with pytest.raises(asyncio.TimeoutError):
            await c.close(0)
        await c._publisher.cleanup
        assert timer.cancelled()
        assert c._publisher.timer is None
        assert (await receipt).status == "unknown"

    asyncio.run(run())
