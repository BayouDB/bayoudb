import asyncio
import concurrent.futures
import json
import math
import threading
import time
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from functools import partial
from typing import Any

import grpc

from . import ingest_pb2 as wire

LIMIT = 16 << 20


@dataclass(frozen=True)
class BatchOptions:
    max_events: int = 1000
    max_bytes: int = 1 << 20
    linger_ms: int = 5
    concurrency: int = 4
    queue_events: int = 20000
    queue_bytes: int = 32 << 20

    def __post_init__(self):
        for name, value in vars(self).items():
            if type(value) is not int or value < (0 if name == "linger_ms" else 1):
                raise ValueError(name)
        if self.max_events > 10000 or self.max_bytes > LIMIT:
            raise ValueError("batch exceeds BayouDB limits")


class QueueFull(Exception):
    """The event was never admitted."""


@dataclass(frozen=True)
class Group:
    group: str
    partition: str
    event_indices: tuple[int, ...]
    committed: bool
    buffered: bool
    retryable: bool | None
    error_kind: str | None


@dataclass(frozen=True)
class UnwritableRow:
    event_index: int
    code: str
    message: str


@dataclass(frozen=True)
class Receipt:
    status: str
    index: int
    code: str | None = None
    groups: tuple[Group, ...] = ()
    unwritable_rows: tuple[UnwritableRow, ...] = ()
    retry_note: str | None = None


@dataclass(eq=False)
class _FailureWindow:
    ready: threading.Event = field(default_factory=threading.Event)
    # None for work already complete at capture, including zero-timeout drains.
    ready_at: float | None = None

    through: int = 0
    count: int = 0
    first: Receipt | None = None

    def late(self, deadline):
        return (
            deadline is not None
            and self.ready_at is not None
            and self.ready_at >= deadline
        )


class DeliveryError(Exception):
    def __init__(self, count: int, first: Receipt):
        self.count, self.first = count, first
        super().__init__(
            f"{count} unsuccessful events, first outcome {first.status} ({first.code})"
        )


def _receipts(report, count):
    if report.accepted + len(report.rejected) != count:
        raise ValueError("invalid report")
    rejected = {r.index: r.code for r in report.rejected}
    groups = [[] for _ in range(count)]
    rows = [[] for _ in range(count)]
    retry = set(report.retry.event_indices)
    for g in report.groups:
        group = Group(
            g.group,
            g.partition,
            tuple(g.event_indices),
            g.committed,
            g.buffered,
            g.retryable if g.HasField("retryable") else None,
            g.error_kind or None,
        )
        for i in group.event_indices:
            groups[i].append(group)
    for row in report.unwritable_rows:
        rows[row.event_index].append(
            UnwritableRow(row.event_index, row.code, row.message)
        )
    for i, relevant in enumerate(groups):
        good = sum(g.committed or g.buffered for g in relevant)
        if i in rejected:
            status = "rejected"
        elif rows[i] or good < len(relevant):
            status = "partial" if good else "failed"
        elif not relevant:
            status = "nothing_to_write"
        else:
            status = "committed" if relevant[0].committed else "buffered"
        yield Receipt(
            status,
            i,
            rejected.get(i),
            tuple(relevant),
            tuple(rows[i]),
            report.retry.note if i in retry else None,
        )


def _serialize(event):
    if not isinstance(event, dict):
        raise TypeError("expected a JSON object")
    data = json.dumps(
        event, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode()
    if len(data) > LIMIT:
        raise ValueError("body_too_large")
    return data


class _ReceiptFuture(concurrent.futures.Future):
    """Never block the event loop that must deliver the next receipt."""

    def __init__(self, worker, lock):
        super().__init__()
        self._worker = worker
        self._delivery_lock = lock
        self._on_delivery = []

    def add_done_callback(self, fn):
        # Resolve under the admission lock so flush cannot outrun the receipt,
        # but always run user callbacks after releasing that lock.
        with self._delivery_lock:
            if not self.done():
                self._on_delivery.append(fn)
                return
        super().add_done_callback(fn)

    def dispatch_callbacks(self):
        callbacks, self._on_delivery = self._on_delivery, []
        for callback in callbacks:
            super().add_done_callback(callback)

    def _check_wait(self, timeout):
        if (
            timeout != 0
            and threading.current_thread() is self._worker
            and not self.done()
        ):
            raise RuntimeError(
                "cannot wait for another receipt from a receipt callback"
            )

    def result(self, timeout=None):
        self._check_wait(timeout)
        return super().result(timeout)

    def exception(self, timeout=None):
        self._check_wait(timeout)
        return super().exception(timeout)


class _Publisher:
    """A single scheduler, owned by the caller's loop or a dedicated sync-client thread."""

    def __init__(
        self,
        endpoint,
        api_key,
        *,
        batching=BatchOptions(),
        ack="committed",
        timeout=30,
        tls=True,
        compression=False,
        ca_certificates=None,
    ):
        if (
            ack not in ("committed", "buffered")
            or not math.isfinite(timeout)
            or timeout <= 0
        ):
            raise ValueError("invalid ack or timeout")
        if not endpoint or not api_key:
            raise ValueError("endpoint and api_key are required")
        if (
            not isinstance(api_key, str)
            or not api_key.isascii()
            or not api_key.isprintable()
        ):
            raise ValueError("invalid api_key")
        if not isinstance(tls, bool):
            raise TypeError("tls must be a boolean")
        self.options = batching
        self.timeout = timeout
        self.ack = (
            wire.ACK_MODE_BUFFERED if ack == "buffered" else wire.ACK_MODE_COMMITTED
        )
        self.metadata = (("authorization", f"Bearer {api_key}"),)
        self.lock = threading.Condition()
        self.pending = OrderedDict()
        self.sequence = 0
        self.size = 0
        self.batch = []
        self.batch_size = 2
        self.ready = deque()
        self.closed = False
        self.aborting = False
        self.close_deadline = None
        self.barriers = []
        self.current = _FailureWindow()
        self.tasks = set()
        self.timer = None
        self.scheduled = False
        self.worker = threading.current_thread()
        self.loop = asyncio.get_running_loop()
        self.changed = asyncio.Event()
        opts = {
            "options": [
                ("grpc.max_receive_message_length", 64 << 20),
                ("grpc.enable_retries", 0),
            ],
            "compression": grpc.Compression.Gzip if compression else None,
        }
        if tls:
            self.channel = grpc.aio.secure_channel(
                endpoint, grpc.ssl_channel_credentials(ca_certificates), **opts
            )
        else:
            self.channel = grpc.aio.insecure_channel(endpoint, **opts)
        self.rpc = self.channel.unary_unary(
            "/bayou.ingest.v1.IngestService/Publish",
            request_serializer=wire.PublishRequest.SerializeToString,
            response_deserializer=wire.PublishResponse.FromString,
        )

    def _schedule(self):
        if not self.scheduled:
            self.scheduled = True
            self.loop.call_soon_threadsafe(self._pump)

    def _seal(self):
        if self.batch:
            self.ready.append(self.batch)
            self.batch = []
            self.batch_size = 2
            self._schedule()

    def enqueue_many(self, events, sync=False):
        # Validate the entire submission before publishing any prefix.
        encoded = []
        size = 0
        for event in events:
            data = _serialize(event)
            size += len(data)
            if (
                size > self.options.queue_bytes
                or len(encoded) >= self.options.queue_events
            ):
                raise QueueFull()
            encoded.append(data)

        def check_capacity():
            if self.closed:
                raise RuntimeError("closed")
            if (
                size + self.size > self.options.queue_bytes
                or len(encoded) + len(self.pending) > self.options.queue_events
            ):
                raise QueueFull()

        # Avoid allocating receipts for a full queue, but keep the expensive
        # allocations outside the lock so the worker can release capacity.
        with self.lock:
            check_capacity()
        futures = [self._future(sync) for _ in encoded]
        with self.lock:
            check_capacity()
            for data, future in zip(encoded, futures):
                self._append(data, future)
            return futures

    def _future(self, sync):
        if not sync:
            return self.loop.create_future()
        future = _ReceiptFuture(self.worker, self.lock)
        future.set_running_or_notify_cancel()
        return future

    def enqueue(self, data, sync=False, wait=False):
        opts = self.options
        if len(data) > opts.queue_bytes:
            raise QueueFull("event exceeds queue capacity")
        with self.lock:
            while not self.closed and (
                len(self.pending) >= opts.queue_events
                or self.size + len(data) > opts.queue_bytes
            ):
                if not wait:
                    raise QueueFull()
                self.lock.wait()
            if self.closed:
                raise RuntimeError("closed")
            future = self._future(sync)
            self._append(data, future)
            return future

    def _append(self, data, future):
        opts = self.options
        if self.batch and time.monotonic() >= self.deadline:
            self._seal()
        if self.batch_size + len(data) + bool(self.batch) > opts.max_bytes:
            self._seal()
        if not self.batch:
            self.deadline = time.monotonic() + opts.linger_ms / 1000
            self._schedule()
        self.batch_size += len(data) + bool(self.batch)
        self.batch.append((future, data))
        self.sequence += 1
        self.pending[future] = (len(data), self.sequence, len(self.batch) - 1)
        self.size += len(data)
        if len(self.batch) >= opts.max_events or self.batch_size >= opts.max_bytes:
            self._seal()

    def shutdown_expired(self):
        return self.aborting or (
            self.close_deadline is not None and time.monotonic() >= self.close_deadline
        )

    def _pump(self):
        with self.lock:
            self.scheduled = False
            if self.shutdown_expired():
                return
            if self.timer:
                self.timer.cancel()
                self.timer = None
            if self.batch:
                delay = self.deadline - time.monotonic()
                if delay <= 0:
                    self._seal()
                else:
                    self.timer = self.loop.call_later(delay, self._pump)
            while self.ready and len(self.tasks) < self.options.concurrency:
                batch = self.ready.popleft()
                task = self.loop.create_task(self._send(batch))
                self.tasks.add(task)
                task.add_done_callback(partial(self._done, batch))

    def _done(self, batch, task):
        self.tasks.discard(task)
        if task.cancelled() and not self.shutdown_expired():
            for index, (future, _) in enumerate(batch):
                self._finish(future, Receipt("unknown", index, "cancelled"))
        self._pump()

    async def _send(self, batch):
        try:
            data = (
                batch[0][1]
                if len(batch) == 1
                else b"[" + b",".join(d for _, d in batch) + b"]"
            )
            request = wire.PublishRequest(json=data, ack=self.ack)
            # Close may have abandoned this batch while the request was built.
            if self.shutdown_expired():
                return
            report = await self.rpc(
                request,
                timeout=self.timeout,
                metadata=self.metadata,
            )
            results = list(_receipts(report, len(batch)))
        except Exception as exc:  # noqa: BLE001 - settle every receipt on transport or decoding errors
            status, code = "unknown", type(exc).__name__
            if isinstance(exc, grpc.aio.AioRpcError):
                code = exc.details() or exc.code().name
                if exc.code() in (
                    grpc.StatusCode.INVALID_ARGUMENT,
                    grpc.StatusCode.UNAUTHENTICATED,
                ) or (
                    exc.code() == grpc.StatusCode.RESOURCE_EXHAUSTED
                    and code
                    in (
                        "body_too_large",
                        "batch_too_large",
                        "archive_limit_exceeded",
                        "extracted_rows_limit_exceeded",
                        "extracted_rows_bytes_limit_exceeded",
                    )
                ):
                    status = "rejected"
            results = [Receipt(status, i, code) for i in range(len(batch))]
        if self.shutdown_expired():
            return
        for (future, _), result in zip(batch, results):
            self._finish(future, result)

    def _finish(self, future, result, callbacks=None):
        with self.lock:
            # Only shutdown cleanup may settle receipts after expiration.
            if callbacks is None and self.shutdown_expired():
                return
            if future not in self.pending:
                return
            size, sequence, _ = self.pending.pop(future)
            self.size -= size
            if result.status not in ("committed", "buffered", "nothing_to_write"):
                window = next(
                    (b for b in self.barriers if sequence <= b.through), self.current
                )
                window.count += 1
                window.first = window.first or result
            if not future.cancelled():
                future.set_result(result)
            self._signal_waiters()
        if isinstance(future, _ReceiptFuture):
            if future._on_delivery:
                if callbacks is None:
                    future.dispatch_callbacks()
                else:
                    callbacks.append(future)
        else:
            self.changed.set()

    def _signal_waiters(self):
        self.lock.notify_all()
        if self.barriers and self.complete(self.barriers[0]):
            window = self.barriers[0]
            if not window.ready.is_set():
                window.ready_at = time.monotonic()
                window.ready.set()

    def acquire(self, deadline):
        return self.lock.acquire(
            timeout=-1 if deadline is None else _remaining(deadline)
        )

    def capture(self, close, deadline=None):
        # Seal under the same lock as admission, before yielding to the worker.
        if not self.acquire(deadline):
            raise asyncio.TimeoutError()  # noqa: UP041 - distinct on Python 3.10
        try:
            if self.closed:
                raise RuntimeError("closed")
            if close:
                self.closed = True
                self.close_deadline = deadline
                self.lock.notify_all()
            self._seal()
            window = self.current
            window.through = self.sequence
            self.barriers.append(window)
            self.current = _FailureWindow()
            if self.complete(window):
                window.ready.set()
            return window
        finally:
            self.lock.release()

    def complete(self, window):
        # OrderedDict keeps the oldest pending lookup O(1) after prefix deletions.
        # Earlier waiters can still transfer failures if cancelled.
        with self.lock:
            return self.barriers[0] is window and (
                not self.pending
                or next(iter(self.pending.values()))[1] > window.through
            )

    def retire(self, window, completed):
        with self.lock:
            i = self.barriers.index(window)
            self.barriers.pop(i)
            if not completed:
                following = self.barriers[i] if i < len(self.barriers) else self.current
                following.count += window.count
                following.first = window.first or following.first
            self._signal_waiters()
        if completed and window.first:
            raise DeliveryError(window.count, window.first)

    def abort_pending(self):
        with self.lock:
            self.batch.clear()
            self.ready.clear()
            self.lock.notify_all()
            pending = [
                (future, index) for future, (_, _, index) in self.pending.items()
            ]
        callbacks = []
        for future, index in pending:
            self._finish(future, Receipt("unknown", index, "shutdown"), callbacks)
        if callbacks:

            def dispatch():
                for future in callbacks:
                    future.dispatch_callbacks()

            self.loop.call_soon_threadsafe(dispatch)

    async def disconnect(self):
        if self.timer:
            self.timer.cancel()
            self.timer = None
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        await self.channel.close()

    def drain(self, close, deadline):
        window = self.capture(close, deadline)
        # Capture a zero deadline before a ready RPC can resume on the loop.
        expired = _remaining(deadline) == 0 and not self.complete(window)
        if close and expired:
            self.aborting = True
        return self._wait_for_window(window, close, deadline, expired)

    async def _cleanup(self):
        try:
            # Let the timeout reach the shielded caller before bulk settlement.
            await self.close_returned.wait()
        finally:
            self.abort_pending()
            await self.disconnect()

    async def _wait_for_window(self, window, close, deadline, expired):
        if close:
            self.changed.set()

        async def wait():
            while True:
                self.changed.clear()
                if self.complete(window):
                    return
                await self.changed.wait()

        completed = False
        try:
            if expired:
                raise asyncio.TimeoutError()  # noqa: UP041 - distinct on Python 3.10
            if not self.complete(window):
                await asyncio.wait_for(wait(), _remaining(deadline))
            if window.late(deadline):
                raise asyncio.TimeoutError()  # noqa: UP041 - distinct on Python 3.10
            completed = True
        finally:
            self.changed.set()
            try:
                self.retire(window, completed)
            finally:
                if close:
                    self.aborting = True
                    if completed:
                        await self.disconnect()
                    else:
                        self.cleanup = self.loop.create_task(self._cleanup())

    def wait_sync(self, window, deadline):
        # An Event needs no admission lock to wake after a deadline.
        try:
            completed = window.ready.wait(_remaining(deadline))
            if not self.acquire(deadline):
                raise asyncio.TimeoutError()  # noqa: UP041 - distinct on Python 3.10
        except BaseException:
            # A cancelled waiter must not block every later flush. If admission
            # is busy, let the worker transfer failures after the lock clears.
            if self.lock.acquire(blocking=False):
                try:
                    self.retire(window, False)
                finally:
                    self.lock.release()
            else:
                self.loop.call_soon_threadsafe(self.retire, window, False)
            raise
        try:
            completed = completed and not window.late(deadline)
            self.retire(window, completed)
            if not completed:
                raise asyncio.TimeoutError()  # noqa: UP041 - distinct on Python 3.10
        finally:
            self.lock.release()


def _deadline(timeout):
    if timeout is None:
        return None
    if (
        not isinstance(timeout, (int, float))
        or not 0 <= timeout <= threading.TIMEOUT_MAX
    ):
        raise ValueError("timeout must be finite and within the supported timer range")
    return time.monotonic() + timeout


def _remaining(deadline):
    return (
        None
        if deadline is None
        else min(threading.TIMEOUT_MAX, max(0, deadline - time.monotonic()))
    )


class AsyncIngestClient:
    def __init__(self, endpoint: str, api_key: str, **options):
        self._publisher = _Publisher(endpoint, api_key, **options)
        self._shutdown = None

    def publish(self, event: dict[str, Any]) -> asyncio.Future[Receipt]:
        return self._publisher.enqueue(_serialize(event))

    def publish_wait(self, event):
        return self._publish_wait(_serialize(event))

    async def _publish_wait(self, data):
        p = self._publisher
        if len(data) > p.options.queue_bytes:
            raise QueueFull("event exceeds queue capacity")
        while True:
            p.changed.clear()
            try:
                receipt = p.enqueue(data)
                break
            except QueueFull:
                await p.changed.wait()
        return await receipt

    def publish_many(self, events):
        return asyncio.gather(*self._publisher.enqueue_many(events))

    async def flush(self, timeout=None):
        await self._publisher.drain(False, _deadline(timeout))

    async def close(self, timeout=None):
        deadline = _deadline(timeout)
        if self._shutdown is None:
            self._publisher.close_returned = asyncio.Event()
            self._shutdown = asyncio.create_task(self._publisher.drain(True, deadline))
            try:
                await asyncio.shield(self._shutdown)
            finally:
                self._publisher.close_returned.set()
        else:
            await asyncio.wait_for(asyncio.shield(self._shutdown), _remaining(deadline))

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.close()


class IngestClient:
    def __init__(self, endpoint: str, api_key: str, **options):
        ready = concurrent.futures.Future()

        def run():
            async def main():
                self._stop = asyncio.Event()
                publisher = _Publisher(endpoint, api_key, **options)
                ready.set_result(publisher)
                await self._stop.wait()
                await publisher.disconnect()

            try:
                asyncio.run(main())
            except Exception as exc:
                if not ready.done():
                    ready.set_exception(exc)
                else:
                    raise

        self._closing = threading.Lock()
        self._shutdown = None
        self._thread = threading.Thread(target=run, daemon=True, name="bayoudb")
        self._thread.start()
        self._publisher = ready.result()

    def publish(self, event: dict[str, Any]) -> concurrent.futures.Future[Receipt]:
        return self._publisher.enqueue(_serialize(event), sync=True)

    def publish_wait(self, event):
        return self._publisher.enqueue(
            _serialize(event),
            sync=True,
            wait=threading.current_thread() is not self._thread,
        )

    def publish_many(self, events):
        return self._publisher.enqueue_many(events, sync=True)

    def flush(self, timeout=None):
        if threading.current_thread() is self._thread:
            raise RuntimeError("cannot flush from a receipt callback")
        deadline = _deadline(timeout)
        p = self._publisher
        p.wait_sync(p.capture(False, deadline), deadline)

    def close(self, timeout=None):
        if threading.current_thread() is self._thread:
            raise RuntimeError("cannot close from a receipt callback")
        deadline = _deadline(timeout)
        p = self._publisher
        if not self._closing.acquire(
            timeout=-1 if deadline is None else _remaining(deadline)
        ):
            raise asyncio.TimeoutError()  # noqa: UP041 - distinct on Python 3.10
        try:
            owner = self._shutdown is None
            if owner:
                self._shutdown = concurrent.futures.Future()
            shutdown = self._shutdown
        finally:
            self._closing.release()
        if not owner:
            # Future.result(timeout) raises a different timeout on Python 3.10.
            done, _ = concurrent.futures.wait([shutdown], timeout=_remaining(deadline))
            if not done:
                raise asyncio.TimeoutError()  # noqa: UP041 - distinct on Python 3.10
            return shutdown.result()
        try:
            interrupted = True
            try:
                p.wait_sync(p.capture(True, deadline), deadline)
                interrupted = False
            except DeliveryError:
                interrupted = False
                raise
            finally:
                p.closed = True
                p.aborting = True
                if interrupted:
                    # The worker may itself be busy in a user callback. Settle
                    # outstanding futures independently, then stop its loop.
                    def cleanup():
                        try:
                            p.abort_pending()
                        finally:
                            p.loop.call_soon_threadsafe(self._stop.set)

                    threading.Thread(
                        target=cleanup, name="bayoudb-shutdown", daemon=True
                    ).start()
                else:
                    p.loop.call_soon_threadsafe(self._stop.set)
                self._thread.join(_remaining(deadline))
        except BaseException as error:
            shutdown.set_exception(error)
            raise
        shutdown.set_result(None)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
