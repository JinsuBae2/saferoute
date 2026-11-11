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
        # True while the server is running this room's step, so steps never overlap or queue up.
        self.busy = False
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


class AiQueue:
    """Video AI analysis for all rooms, one job at a time; the rest wait in order.

    A job belongs to one room and one run. Ending or resetting the room removes its waiting job and
    stops its running one, and a job whose run is no longer current is never started. Results that
    still arrive late carry the old run_id and are refused by that room's controller.
    """
    KILL_AFTER_SECONDS = 5

    def __init__(self, launch=None):
        # launch(room, run_id) -> handle with poll() -> None | exit code, terminate() and kill(). None: no model/video here.
        self.launch = launch
        self.lock = RLock()
        self.jobs = []      # waiting and running, in order; at most one has a handle
        self.finished = {}  # room_id -> (run_id, "DONE" | "FAILED")
        # A job told to stop still holds the single slot until its process has really exited.
        self.stopping = None  # {"handle", "kill_at", "killed"}
        self.now = time.monotonic

    def status(self, room):
        run_id = room.runner.run_id
        with self.lock:
            waiting = [job for job in self.jobs if job["handle"] is None]
            for job in self.jobs:
                if job["room_id"] == room.room_id and job["run_id"] == run_id:
                    running = job["handle"] is not None
                    return {"state": "RUNNING" if running else "QUEUED",
                            "position": None if running else waiting.index(job) + 1, "run_id": run_id}
            done = self.finished.get(room.room_id)
            if done is not None and done[0] == run_id:
                return {"state": done[1], "position": None, "run_id": run_id}
            return {"state": "IDLE" if self.launch is not None else "UNAVAILABLE", "position": None, "run_id": None}

    def request(self, room, rooms):
        if self.launch is None:
            raise RoomError(503, "AI_UNAVAILABLE", "이 서버에는 영상 AI 분석이 연결되어 있지 않습니다")
        run_id = room.runner.run_id
        with self.lock:
            # One job per room and run: repeated requests cannot grow the queue.
            if not any(job["room_id"] == room.room_id and job["run_id"] == run_id for job in self.jobs):
                self.finished.pop(room.room_id, None)
                self.jobs.append({"room_id": room.room_id, "run_id": run_id, "handle": None})
        self.step(rooms)
        return self.status(room)

    def drop(self, room, reason=None):
        """The room ended or was reset: forget its work."""
        with self.lock:
            mine = [job for job in self.jobs if job["room_id"] == room.room_id]
            self.jobs = [job for job in self.jobs if job["room_id"] != room.room_id]
            self.finished.pop(room.room_id, None)
            for job in mine:
                if job["handle"] is None: continue
                # Ask it to stop, but keep the slot: terminate() returning is not the process being gone.
                self.stopping = {"handle": job["handle"], "kill_at": self.now() + self.KILL_AFTER_SECONDS, "killed": False}
                try: job["handle"].terminate()
                except Exception: LOGGER.exception("AI job for room %s did not accept the stop request", room.room_id)

    def step(self, rooms):
        """Collect a finished job, then start the next one that is still valid. rooms: live rooms by id."""
        with self.lock:
            if self.stopping is not None:
                # Never blocks: each call only looks. The slot stays taken until poll() reports the exit.
                handle = self.stopping["handle"]
                if handle.poll() is None:
                    if not self.stopping["killed"] and self.now() >= self.stopping["kill_at"]:
                        self.stopping["killed"] = True
                        LOGGER.warning("AI job ignored the stop request; killing it")
                        try: handle.kill()
                        except Exception: LOGGER.exception("AI job could not be killed; the AI slot stays taken")
                    return
                self.stopping = None  # exited and reaped
            running = next((job for job in self.jobs if job["handle"] is not None), None)
            if running is not None:
                code = running["handle"].poll()
                if code is None: return
                self.jobs.remove(running)
                self.finished[running["room_id"]] = (running["run_id"], "DONE" if code == 0 else "FAILED")
            while self.jobs:
                job = self.jobs[0]
                room = rooms.get(job["room_id"])
                if room is None or room.closed or room.runner.run_id != job["run_id"]:
                    self.jobs.pop(0)  # its room or run is gone; never start it
                    continue
                try:
                    job["handle"] = self.launch(room, job["run_id"])
                    return
                except Exception:
                    LOGGER.exception("AI job for room %s could not start", job["room_id"])
                    self.jobs.pop(0)
                    self.finished[job["room_id"]] = (job["run_id"], "FAILED")


class RoomManager:
    def __init__(self, building, scenario, runs_dir, *, capacity=5, idle_seconds=600, clock=None, now=None,
                 ai_launch=None, explainer=None):
        self.building, self.scenario, self.runs_dir = building, scenario, Path(runs_dir) / "rooms"
        self.capacity, self.idle_seconds = capacity, idle_seconds
        self.clock, self.now = clock, now or time.monotonic
        self.lock = RLock()
        self.rooms = {}
        self.preparing = 0
        self.ai = AiQueue(ai_launch)
        # explainer(room) -> explanation Service for that room, or None when explanations are not configured here.
        self.explainer = explainer
        self.listeners = [self.ai.drop, self._forget_run]  # called with (room, reason) when a room is closed or reset
        # Internal callers (AI worker) prove themselves with this, never with a browser cookie.
        self.internal_token = secrets.token_urlsafe(32)
        # room_id -> what could not be closed cleanly. Such a room's evidence is incomplete, not "ended normally".
        self.close_failures = {}
        # Each room has at most one step and one closing in flight, so this many workers never lets one room starve another.
        self.pool = ThreadPoolExecutor(max_workers=capacity * 3, thread_name_prefix="room")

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

    def _detach(self, room):
        """Take the room out of service at once. From here no request can find, extend or revive it, and no step is scheduled."""
        with self.lock:
            if self.rooms.pop(room.room_id, None) is None: return False
            room.closed = True
            return True

    def _finish(self, room, reason):
        """Release what a detached room held. May be slow (log writes); never called while holding the manager lock."""
        self._notify(room, reason)
        failures = []
        steps = [(name, getattr(extra, "close", None)) for name, extra in room.extras.items()]
        # The controller is closed even if the runner could not write its last record, and the other way round.
        for name, close in [*steps, ("runner", room.runner.close), ("controller", room.controller.close)]:
            if close is None: continue
            try: close()
            except Exception as error:
                LOGGER.exception("Room %s: %s did not close; its evidence is incomplete", room.room_id, name)
                failures.append(f"{name}: {type(error).__name__}")
        if failures:
            with self.lock: self.close_failures[room.room_id] = failures

    def close(self, room, reason):
        """End a room. Safe to repeat: only the first call does anything."""
        if self._detach(room): self._finish(room, reason)

    def restart(self, room):
        """New run in the same room. Work bound to the previous run is dropped first."""
        self._notify(room, "reset")
        room.runner.restart()
        room.error = None

    @staticmethod
    def _forget_run(room, reason):
        # Preview frames and detections belong to the run that produced them.
        if reason == "reset": room.extras.pop("preview", None)

    def _notify(self, room, reason):
        for listener in self.listeners:
            try: listener(room, reason)
            except Exception: LOGGER.exception("Room listener failed")

    def _step(self, room):
        try: room.step()
        finally: room.busy = False

    def step_all(self, wait=True):
        """Advance every room once. The server calls this with wait=False so that a slow room,
        or a room that is slow to close, never delays the others. Work for one room never overlaps
        and never queues up: a room still busy with its previous step is simply skipped this time."""
        now = self.now()
        started = []
        with self.lock:
            rooms = list(self.rooms.values())
        for room in rooms:
            if now - room.last_seen >= self.idle_seconds:
                # The seat is returned now; finishing its records happens off to the side.
                if self._detach(room): started.append(self.pool.submit(self._finish, room, "expired"))
                continue
            with self.lock:
                if room.closed or room.busy: continue
                room.busy = True
            started.append(self.pool.submit(self._step, room))
        if wait:
            for future in started: future.result()
        with self.lock:
            live = dict(self.rooms)
        self.ai.step(live)

    def shutdown(self):
        with self.lock:
            rooms = list(self.rooms.values())
        for room in rooms:
            self.close(room, "shutdown")
        self.pool.shutdown(wait=True)
