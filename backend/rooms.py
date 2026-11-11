"""Personal demo rooms: up to N isolated controller+simulation pairs inside this one process.

Each room owns its own Controller and scenario Runner (the existing classes, unchanged), so
alarms, routes, sign acks, simulation time and run evidence never cross rooms. The building
is shared read-only. Rooms are not restored after a server restart.
"""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import logging
import secrets
from pathlib import Path
from threading import RLock
import time
from uuid import uuid4

import httpx

from scenario_runner.runner import Runner

from .contracts import ContractError
from .controller import Controller

LOGGER = logging.getLogger(__name__)
COOKIE = "saferoute_room"
ROOM_HEADER, INTERNAL_HEADER = "X-Saferoute-Room", "X-Saferoute-Internal"


class RoomError(Exception):
    """Room-level refusal. Not part of the C02 contract error list, so it has its own response."""
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code = status, code

    def body(self):
        return {"error": {"code": self.code, "message": str(self), "field": None}}


class _Reply:
    def __init__(self, status, body):
        self.status_code, self._body = status, body

    @property
    def is_success(self): return 200 <= self.status_code < 300
    def json(self): return self._body

    def raise_for_status(self):
        if not self.is_success: raise httpx.HTTPError(f"controller refused: {self.status_code}")
        return self


class LocalClient:
    """The Runner's controller client without HTTP: same paths, same JSON, direct calls."""
    def __init__(self, controller):
        self.controller = controller

    def _call(self, function, *args):
        try:
            value = function(*args)
        except ContractError as error:
            return _Reply(error.status_code, error.to_response().model_dump(mode="json"))
        return _Reply(200, value.model_dump(mode="json"))

    def get(self, path):
        controller = self.controller
        calls = {"/api/session": controller.session, "/api/state": controller.snapshot,
                 "/api/building": lambda: controller.building}
        return self._call(calls[path])

    def post(self, path, json):
        controller = self.controller
        calls = {"/api/events": controller.receive, "/api/control/arm": controller.arm,
                 "/api/control/reset": controller.reset, "/api/control/clear": controller.clear}
        return self._call(calls[path], json)


class Room:
    def __init__(self, room_id, token, controller, runner, now):
        self.room_id, self.controller, self.runner = room_id, controller, runner
        self.token_hash = hashlib.sha256(token.encode()).hexdigest()
        self.last_seen = now
        self.error = None
        self.closed = False
        # Per-room extras created on demand by the HTTP layer (preview store, explanation service).
        self.extras = {}

    def step(self):
        """One simulation tick and observation expiry. Called only by the server, never extends the room."""
        if self.closed or self.error: return
        try:
            self.runner.tick()
            self.controller.expire()
        except Exception as error:  # one room's failure must stay in that room
            LOGGER.exception("Room %s stopped", self.room_id)
            self.error = type(error).__name__

    def info(self, manager):
        state = self.runner.state()
        return {"room_id": self.room_id, "run_id": state.run_id,
                "status": "FAILED" if self.error else "READY", "simulation_status": state.status,
                "idle_seconds": manager.idle_seconds, **manager.availability()}


class RoomManager:
    def __init__(self, building, scenario, runs_dir, *, capacity=5, idle_seconds=600, clock=None, now=None):
        self.building, self.scenario, self.runs_dir = building, scenario, Path(runs_dir) / "rooms"
        self.capacity, self.idle_seconds = capacity, idle_seconds
        self.clock, self.now = clock, now or time.monotonic
        self.lock = RLock()
        self.rooms = {}
        self.preparing = 0
        self.listeners = []  # called with (room, reason) after a room is closed or reset
        # Internal callers (AI worker) prove themselves with this, never with a browser cookie.
        self.internal_token = secrets.token_urlsafe(32)
        self.pool = ThreadPoolExecutor(max_workers=capacity, thread_name_prefix="room")

    def availability(self):
        with self.lock:
            return {"capacity": self.capacity, "in_use": len(self.rooms) + self.preparing}

    def _build(self):
        """A fully prepared room, or an exception with nothing left running."""
        room_id, token = uuid4().hex, secrets.token_urlsafe(32)
        directory = self.runs_dir / room_id
        controller = Controller(self.building, directory, clock=self.clock, operator_id=f"room-{room_id[:8]}")
        runner = None
        try:
            runner = Runner(self.building, self.scenario, LocalClient(controller), directory, clock=self.clock)
            runner.auto_arm = True
            for _ in range(200):
                runner.tick()
                if runner.status != "WAITING_FOR_ARM": break
                time.sleep(.02)
            if runner.status != "RUNNING":
                raise RuntimeError(f"room simulation did not start: {runner.status} {runner.error_code}")
        except BaseException:
            if runner is not None: runner.close()
            controller.close()
            raise
        return Room(room_id, token, controller, runner, self.now()), token

    def create(self):
        with self.lock:
            if len(self.rooms) + self.preparing >= self.capacity:
                raise RoomError(409, "ROOM_FULL", "현재 체험방이 모두 사용 중입니다")
            self.preparing += 1  # a room being prepared already holds a seat
        room = None
        try:
            room, token = self._build()
        except Exception as error:
            LOGGER.exception("Room creation failed")
            raise RoomError(503, "ROOM_CREATE_FAILED", "체험방을 준비하지 못했습니다") from error
        finally:
            with self.lock:
                self.preparing -= 1
                if room is not None: self.rooms[room.room_id] = room
        return room, token

    def by_token(self, token):
        """The caller's own room. This is a user request, so it keeps the room alive."""
        digest = hashlib.sha256((token or "").encode()).hexdigest()
        with self.lock:
            room = next((r for r in self.rooms.values() if hmac.compare_digest(r.token_hash, digest)), None)
            if room is None:
                raise RoomError(401, "ROOM_NOT_FOUND", "체험이 종료되었습니다. 새 체험을 시작해 주세요")
            room.last_seen = self.now()
            return room

    def internal(self, room_id, credential):
        """Server-side workers only. Does not extend the room."""
        with self.lock:
            room = self.rooms.get(room_id or "")
            if room is None or not hmac.compare_digest(credential or "", self.internal_token):
                raise RoomError(403, "INTERNAL_ACCESS_DENIED", "내부 접근 권한이 없습니다")
            return room

    def close(self, room, reason):
        with self.lock:
            # Remove first: a late request can no longer find, extend or revive this room.
            if self.rooms.pop(room.room_id, None) is None: return
            room.closed = True
        self._notify(room, reason)
        for extra in room.extras.values():
            close = getattr(extra, "close", None)
            if close is not None:
                try: close()
                except Exception: LOGGER.exception("Room %s extra did not close", room.room_id)
        try:
            room.runner.close()
            room.controller.close()
        except (ContractError, OSError):
            LOGGER.exception("Room %s evidence could not be finalized", room.room_id)

    def restart(self, room):
        """New run in the same room. Work bound to the previous run is dropped first."""
        self._notify(room, "reset")
        room.runner.restart()
        room.error = None

    def _notify(self, room, reason):
        for listener in self.listeners:
            try: listener(room, reason)
            except Exception: LOGGER.exception("Room listener failed")

    def step_all(self):
        now = self.now()
        with self.lock:
            rooms = list(self.rooms.values())
        for room in rooms:
            if now - room.last_seen >= self.idle_seconds:
                self.close(room, "expired")
        # Rooms tick side by side so a slow or broken room cannot hold the others back.
        list(self.pool.map(Room.step, [room for room in rooms if not room.closed]))

    def shutdown(self):
        with self.lock:
            rooms = list(self.rooms.values())
        for room in rooms:
            self.close(room, "shutdown")
        self.pool.shutdown(wait=True)
