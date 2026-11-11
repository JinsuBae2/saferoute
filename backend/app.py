"""Local/internal control API. Run a single worker; deployment access is separate."""

import asyncio
from contextlib import asynccontextmanager, suppress
import json
import logging
import os
from pathlib import Path
from fastapi import APIRouter, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response

from .contracts import ContractError, parse_contract
from .contracts.messages import (
    ArmReceipt, ClearReceipt, ClearRequest, ControlRequest, EventReceipt,
    ObservationEvent, ResetReceipt, Session, SignAck, SignCommand, SignState, StateSnapshot,
)
from .contracts.building import Building
from .contracts.messages import SimulationState
from .controller import Controller
from .rooms import COOKIE, INTERNAL_HEADER, ROOM_HEADER, RoomError, RoomManager

ROOT = Path(__file__).resolve().parents[1]
LOGGER = logging.getLogger(__name__)


async def expire_periodically(controller, interval_seconds=.1):
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await asyncio.to_thread(controller.expire)
        except ContractError:
            LOGGER.exception("Observation expiry stopped; controller is unavailable")
            return


async def step_rooms_periodically(manager, interval_seconds=.1):
    while True:
        await asyncio.sleep(interval_seconds)
        try:
            await asyncio.to_thread(manager.step_all)
        except Exception:
            LOGGER.exception("Room step failed; rooms keep their last state")


def control_routes(controller_of):
    """The controller API once, for whichever controller the request belongs to (shared demo or a room)."""
    router = APIRouter()

    @router.get("/session", response_model=Session)
    def session(request: Request): return controller_of(request).session()

    @router.get("/building", response_model=Building)
    def get_building(request: Request): return controller_of(request).building.model_copy(deep=True)

    @router.get("/state", response_model=StateSnapshot)
    def state(request: Request): return controller_of(request).snapshot()

    @router.post("/events", response_model=EventReceipt)
    def events(request: Request, payload: ObservationEvent):
        return controller_of(request).receive(payload.model_dump(mode="json"))

    @router.get("/signs/{sign_id}/command", response_model=SignCommand)
    def command(request: Request, sign_id: str): return controller_of(request).issue_command(sign_id)

    @router.post("/signs/{sign_id}/ack", response_model=SignState)
    def acknowledge(request: Request, sign_id: str, payload: SignAck):
        return controller_of(request).acknowledge(sign_id, payload.model_dump(mode="json"))

    @router.post("/control/arm", response_model=ArmReceipt)
    def arm(request: Request, payload: ControlRequest): return controller_of(request).arm(payload.model_dump(mode="json"))

    @router.post("/control/clear", response_model=ClearReceipt)
    def clear(request: Request, payload: ClearRequest): return controller_of(request).clear(payload.model_dump(mode="json"))

    @router.post("/control/reset", response_model=ResetReceipt)
    def reset(request: Request, payload: ControlRequest): return controller_of(request).reset(payload.model_dump(mode="json"))

    return router


def create_app(*, building=None, runs_dir=None, clock=None, operator_id=None, rooms=None, room_autotick=True):
    @asynccontextmanager
    async def lifespan(app):
        configured_building = building
        if configured_building is None:
            path = Path(os.environ.get("SAFEROUTE_BUILDING_FILE", str(ROOT / "data/fixtures/two-route-v1.json")))
            configured_building = parse_contract("Building",json.loads(path.read_text(encoding="utf-8")))
        root = runs_dir or Path(os.environ.get("SAFEROUTE_RUNS_DIR",str(ROOT / "runs")))
        app.state.controller = Controller(configured_building, root, clock=clock,
            operator_id=operator_id or os.environ.get("SAFEROUTE_OPERATOR_ID","local-operator"))
        # Personal rooms are opt-in: they need a scenario that can start by itself on this building.
        app.state.rooms = rooms
        scenario_file = os.environ.get("SAFEROUTE_ROOM_SCENARIO_FILE")
        if rooms is None and scenario_file:
            from scenario_runner.config import load_scenario
            app.state.rooms = RoomManager(configured_building, load_scenario(Path(scenario_file), configured_building), root)
        tasks = [asyncio.create_task(expire_periodically(app.state.controller))]
        if app.state.rooms is not None and room_autotick:
            tasks.append(asyncio.create_task(step_rooms_periodically(app.state.rooms)))
        try: yield
        finally:
            for task in tasks:
                task.cancel()
                with suppress(asyncio.CancelledError): await task
            if app.state.rooms is not None:
                await asyncio.to_thread(app.state.rooms.shutdown)
            try:
                await asyncio.to_thread(app.state.controller.close)
            except ContractError:
                LOGGER.exception("Run could not be finalized; logs remain incomplete")

    app = FastAPI(title="saferoute observation API", version="0.1.0", lifespan=lifespan)

    @app.middleware("http")
    async def no_cache(request, call_next):
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(ContractError)
    async def contract_error(request, error):
        return JSONResponse(status_code=error.status_code,content=error.to_response().model_dump(mode="json"))

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, error):
        errors = error.errors()
        structural = [item for item in errors if item["type"] != "invalid_event_combination"]
        first = (structural or errors)[0]
        code = "SCHEMA_VALIDATION_FAILED" if structural else "INVALID_EVENT_COMBINATION"
        field = ".".join(str(part) for part in first["loc"] if part != "body") or None
        contract = ContractError(code,first["msg"],field)
        try:
            # A rejected request is evidence of the controller it was sent to, not of the shared demo.
            target = own_room(request).controller if request.url.path.startswith("/api/room/") else shared_or_internal(request)
            await asyncio.to_thread(target.record_rejection,error.body,contract,request.url.path)
        except RoomError as room_error:
            return await room_error_response(request,room_error)
        except ContractError as audit_error:
            contract = audit_error
        return await contract_error(request,contract)

    @app.exception_handler(RoomError)
    async def room_error_response(request, error):
        return JSONResponse(status_code=error.status,content=error.body())

    def manager():
        if app.state.rooms is None:
            raise RoomError(503, "ROOMS_UNAVAILABLE", "이 서버는 개인 체험방을 제공하지 않습니다")
        return app.state.rooms

    def own_room(request):
        """The browser's own room, proven only by the server-issued cookie. Nothing the client names is trusted."""
        return manager().by_token(request.cookies.get(COOKIE))

    def shared_or_internal(request):
        """/api/* is the shared demo, except for server-side workers that name a room with the internal credential."""
        if ROOM_HEADER in request.headers:
            return manager().internal(request.headers[ROOM_HEADER], request.headers.get(INTERNAL_HEADER)).controller
        return app.state.controller

    def set_cookie(request, response, token):
        secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
        response.set_cookie(COOKIE, token, max_age=86400, httponly=True, samesite="strict", secure=secure, path="/api")

    @app.get("/api/rooms/availability")
    def availability(): return manager().availability()

    @app.post("/api/rooms")
    def enter(request: Request):
        rooms = manager()
        try:
            # Same browser, any tab: back to its own room instead of taking another seat.
            return JSONResponse(rooms.by_token(request.cookies.get(COOKIE)).info(rooms))
        except RoomError:
            pass
        room, token = rooms.create()
        response = JSONResponse(room.info(rooms), status_code=201)
        set_cookie(request, response, token)
        return response

    @app.get("/api/room")
    def room_info(request: Request): return own_room(request).info(manager())

    @app.delete("/api/room")
    def leave(request: Request):
        manager().close(own_room(request), "ended")
        response = Response(status_code=204)
        response.delete_cookie(COOKIE, path="/api")
        return response

    @app.get("/api/room/sim/state", response_model=SimulationState)
    def room_simulation(request: Request): return own_room(request).runner.state()

    @app.post("/api/room/sim/restart", response_model=SimulationState)
    def room_restart(request: Request):
        room = own_room(request)
        manager().restart(room)
        return room.runner.state()

    app.include_router(control_routes(lambda request: own_room(request).controller), prefix="/api/room")
    app.include_router(control_routes(shared_or_internal), prefix="/api")

    @app.get("/api/health")
    def health(): return {"status":"ok"}

    return app
