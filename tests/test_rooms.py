"""개인 체험방: 생성·접근 확인·정원·종료·만료와 방 사이 상태 분리."""

from concurrent.futures import ThreadPoolExecutor
import threading

import pytest
from fastapi.testclient import TestClient

from backend.app import create_app
from backend.rooms import COOKIE, RoomManager
from scenario_runner.config import load_building, load_scenario
from test_manual_fire import event
from test_observation_state import ROOT, clock  # noqa: F401  (fixture)
from test_sign_guidance import ack as sign_ack


@pytest.fixture
def wfi():
    return load_building(ROOT / "data/space/wfi-v1.json")


@pytest.fixture
def setup(wfi, clock, tmp_path):
    manager = RoomManager(wfi, load_scenario(ROOT / "data/scenarios/wfi-idle.json", wfi), tmp_path / "runs",
                          clock=clock, now=lambda: clock.mono / 1000)
    app = create_app(building=wfi, clock=clock, runs_dir=tmp_path / "shared", rooms=manager, room_autotick=False)
    with TestClient(app) as client:
        yield client, manager, clock


def enter(client):
    """새 브라우저 한 명이 입장한다. 그 브라우저의 쿠키 머리말을 돌려준다."""
    client.cookies.clear()
    response = client.post("/api/rooms")
    assert response.status_code == 201, response.text
    token = response.cookies[COOKIE]
    client.cookies.clear()
    assert "httponly" in response.headers["set-cookie"].lower()
    return {"Cookie": f"{COOKIE}={token}"}


def state(client, who):
    response = client.get("/api/room/state", headers=who)
    assert response.status_code == 200, response.text
    return response.json()


def ignite(client, who, clock, source_id):
    run_id = state(client, who)["run_id"]
    response = client.post("/api/room/events", headers=who, json=event(clock, run_id, source_id))
    assert response.status_code == 200, response.text
    return run_id


def causes(client, who):
    return {cause["source_id"] for cause in state(client, who)["active_causes"]}


def test_two_rooms_change_only_their_own_state(setup):
    client, manager, clock = setup
    a, b = enter(client), enter(client)
    assert state(client, a)["run_id"] != state(client, b)["run_id"]
    assert state(client, a)["controller_mode"] == state(client, b)["controller_mode"] == "NORMAL"
    ignite(client, a, clock, "MANUAL-F1-PASSAGE-N")
    ignite(client, b, clock, "MANUAL-F3-CORR-N")
    assert causes(client, a) == {"MANUAL-F1-PASSAGE-N"}
    assert causes(client, b) == {"MANUAL-F3-CORR-N"}
    assert state(client, a)["blocked_edges"] != state(client, b)["blocked_edges"]
    # 공동 시연은 어느 방의 화재도 보지 않는다.
    assert client.get("/api/state").json()["active_causes"] == []


def test_clear_reset_and_end_of_one_room_leave_the_other_running(setup):
    client, manager, clock = setup
    a, b = enter(client), enter(client)
    run_a = ignite(client, a, clock, "MANUAL-F1-PASSAGE-N")
    run_b = ignite(client, b, clock, "MANUAL-F3-CORR-N")
    cleared = client.post("/api/room/control/clear", headers=a, json=dict(
        schema_version=1, run_id=run_a, source_id="MANUAL-F1-PASSAGE-N", hazard_type="FIRE", reason="시험 해제"))
    assert cleared.status_code == 200
    assert causes(client, a) == set() and causes(client, b) == {"MANUAL-F3-CORR-N"}
    # 초기화: 방은 그대로, 실행만 새로 발급된다.
    before = client.get("/api/room", headers=a).json()
    assert client.post("/api/room/sim/restart", headers=a).status_code == 200
    after = client.get("/api/room", headers=a).json()
    assert after["room_id"] == before["room_id"] and after["run_id"] != run_a
    assert state(client, b)["run_id"] == run_b and causes(client, b) == {"MANUAL-F3-CORR-N"}
    # 종료.
    assert client.delete("/api/room", headers=a).status_code == 204
    assert client.get("/api/room/state", headers=a).status_code == 401
    for _ in range(5):
        clock.advance(500)
        manager.step_all()
    assert state(client, b)["run_id"] == run_b and causes(client, b) == {"MANUAL-F3-CORR-N"}
    assert client.get("/api/room/sim/state", headers=b).json()["status"] == "RUNNING"


def test_a_token_only_reaches_its_own_room(setup):
    client, manager, clock = setup
    a, b = enter(client), enter(client)
    room_b = client.get("/api/room", headers=b).json()
    run_b = room_b["run_id"]
    # 증표가 없거나 틀리면 조회·조작 모두 거부된다. 방 번호나 실행 번호를 아는 것은 소용없다.
    for who in ({}, {"Cookie": f"{COOKIE}=guess"}, {"Cookie": f"{COOKIE}={room_b['room_id']}"}):
        assert client.get("/api/room/state", headers=who).status_code == 401
        assert client.get("/api/room/sim/state", headers=who).status_code == 401
        assert client.post("/api/room/sim/restart", headers=who).status_code == 401
        assert client.post("/api/room/events", headers=who, json=event(clock, run_b, "MANUAL-F3-CORR-N")).status_code == 401
        assert client.delete("/api/room", headers=who).status_code == 401
    # A의 증표로 B의 실행 번호를 넣어 조작하면 A의 방에서 실행 불일치로 거부되고, B에는 아무 일도 없다.
    crossed = client.post("/api/room/events", headers=a, json=event(clock, run_b, "MANUAL-F3-CORR-N"))
    assert crossed.status_code == 409 and crossed.json()["error"]["code"] == "RUN_MISMATCH"
    assert causes(client, a) == set() and causes(client, b) == set()
    # 요청 본문이나 주소로 방을 고를 수 없다. 클라이언트가 보낸 번호는 믿지 않는다.
    assert client.get(f"/api/room/state?room_id={room_b['room_id']}", headers=a).json()["run_id"] != run_b
    # 내부 경로는 내부 증표 없이는 열리지 않는다.
    assert client.get("/api/state", headers={"X-Saferoute-Room": room_b["room_id"]}).status_code == 403


def test_sign_acks_count_only_in_their_own_room(setup):
    client, manager, clock = setup
    a, b = enter(client), enter(client)
    sign_id = state(client, a)["signs"][0]["sign_id"]
    command = client.get(f"/api/room/signs/{sign_id}/command", headers=a).json()
    ack = sign_ack(command)
    # A의 응답을 B의 증표로 보내면 B의 방에서 거부되고 B의 집계에 들어가지 않는다.
    stolen = client.post(f"/api/room/signs/{sign_id}/ack", headers=b, json=ack)
    assert stolen.status_code == 409 and stolen.json()["error"]["code"] == "RUN_MISMATCH"
    applied = client.post(f"/api/room/signs/{sign_id}/ack", headers=a, json=ack)
    assert applied.status_code == 200, applied.text
    count = lambda who: sum(s["application_status"] == "APPLIED" for s in state(client, who)["signs"])
    assert count(a) == 1 and count(b) == 0
    assert all(s["application_status"] == "NOT_ISSUED" for s in client.get("/api/state").json()["signs"])


def test_requests_from_before_a_reset_do_not_reach_the_new_run(setup):
    client, manager, clock = setup
    a = enter(client)
    old_run = state(client, a)["run_id"]
    late_fire = event(clock, old_run, "MANUAL-F1-PASSAGE-N")
    assert client.post("/api/room/sim/restart", headers=a).status_code == 200
    late = client.post("/api/room/events", headers=a, json=late_fire)
    assert late.status_code == 409 and late.json()["error"]["code"] == "RUN_MISMATCH"
    late_clear = client.post("/api/room/control/clear", headers=a, json=dict(
        schema_version=1, run_id=old_run, source_id="MANUAL-F1-PASSAGE-N", hazard_type="FIRE", reason="늦은 해제"))
    assert late_clear.status_code == 409
    for _ in range(3):
        clock.advance(100)
        manager.step_all()
    assert state(client, a)["run_id"] != old_run
    assert causes(client, a) == set() and state(client, a)["controller_mode"] == "NORMAL"


def test_capacity_holds_under_concurrent_entry_and_counts_rooms_being_prepared(setup):
    client, manager, clock = setup
    building_now, release = threading.Semaphore(0), threading.Event()
    original = manager._build

    def slow():
        building_now.release()
        release.wait(5)
        return original()

    manager._build = slow
    with ThreadPoolExecutor(12) as pool:
        futures = [pool.submit(manager.create) for _ in range(12)]
        for _ in range(5):
            assert building_now.acquire(timeout=5)
        # 다섯 방이 아직 준비 중일 때 이미 정원이 찼다. 여섯 번째는 준비를 시작하지도 못한다.
        assert not building_now.acquire(timeout=0.3)
        assert manager.availability() == {"capacity": 5, "in_use": 5}
        release.set()
        results = [future.exception() for future in futures]
    assert sum(error is None for error in results) == 5
    assert all(error.code == "ROOM_FULL" for error in results if error is not None)
    assert len(manager.rooms) == 5
    manager._build = original
    client.cookies.clear()
    full = client.post("/api/rooms")
    assert full.status_code == 409 and full.json()["error"]["code"] == "ROOM_FULL"


def test_same_browser_reenters_its_room_instead_of_taking_another_seat(setup):
    client, manager, clock = setup
    a = enter(client)
    room = client.get("/api/room", headers=a).json()
    again = client.post("/api/rooms", headers=a)
    assert again.status_code == 200 and again.json()["room_id"] == room["room_id"]
    assert manager.availability()["in_use"] == 1


def test_seat_returns_after_failed_creation_explicit_end_and_idle_expiry(setup):
    client, manager, clock = setup
    original = manager._build

    def broken():
        raise RuntimeError("runner could not start")

    manager._build = broken
    client.cookies.clear()
    failed = client.post("/api/rooms")
    assert failed.status_code == 503 and failed.json()["error"]["code"] == "ROOM_CREATE_FAILED"
    assert manager.availability()["in_use"] == 0
    manager._build = original
    a, b = enter(client), enter(client)
    assert client.delete("/api/room", headers=a).status_code == 204
    assert manager.availability()["in_use"] == 1
    # 종료된 방은 늦은 요청으로 되살아나지 않는다.
    assert client.get("/api/room/state", headers=a).status_code == 401
    assert client.post("/api/room/sim/restart", headers=a).status_code == 401
    assert manager.availability()["in_use"] == 1
    # 9분 59초에는 남아 있고, 마지막 사용자 접속 뒤 10분이 지나면 반환된다.
    clock.advance(599_000)
    manager.step_all()
    assert manager.availability()["in_use"] == 1
    clock.advance(2_000)
    manager.step_all()
    assert manager.availability()["in_use"] == 0
    assert client.get("/api/room/state", headers=b).status_code == 401


def test_only_user_requests_extend_the_room_not_the_runner_or_internal_calls(setup):
    client, manager, clock = setup
    a, b = enter(client), enter(client)
    room_b = client.get("/api/room", headers=b).json()["room_id"]
    internal = {"X-Saferoute-Room": room_b, "X-Saferoute-Internal": manager.internal_token}
    for _ in range(125):
        clock.advance(5_000)
        manager.step_all()
        if _ % 20 == 0:
            # A는 사용자가 화면을 보고 있고, B는 실행기와 내부(AI) 요청만 계속 들어온다.
            assert client.get("/api/room/state", headers=a).status_code == 200
            if room_b in manager.rooms:
                assert client.get("/api/state", headers=internal).status_code == 200
    assert client.get("/api/room/state", headers=a).status_code == 200
    assert client.get("/api/room/state", headers=b).status_code == 401
    assert manager.availability()["in_use"] == 1


def test_internal_access_is_separate_from_browser_access(setup):
    client, manager, clock = setup
    a = enter(client)
    info = client.get("/api/room", headers=a).json()
    internal = {"X-Saferoute-Room": info["room_id"], "X-Saferoute-Internal": manager.internal_token}
    assert client.get("/api/session", headers=internal).json()["run_id"] == info["run_id"]
    # 내부 증표가 틀리거나, 없는 방이거나, 브라우저 쿠키만으로는 내부 경로에 닿지 못한다.
    assert client.get("/api/session", headers={**internal, "X-Saferoute-Internal": "wrong"}).status_code == 403
    assert client.get("/api/session", headers={**internal, "X-Saferoute-Room": "missing"}).status_code == 403
    assert client.get("/api/session", headers=a).json()["run_id"] != info["run_id"]
    # 브라우저 응답에 내부 증표나 접속 증표가 실리지 않는다.
    assert manager.internal_token not in client.get("/api/room", headers=a).text
    assert a["Cookie"].split("=", 1)[1] not in client.get("/api/room", headers=a).text


def test_one_broken_room_does_not_stop_the_others(setup):
    client, manager, clock = setup
    a, b = enter(client), enter(client)
    room_a = manager.rooms[client.get("/api/room", headers=a).json()["room_id"]]

    def explode():
        raise RuntimeError("room A broke")

    room_a.runner.tick = explode
    before = client.get("/api/room/sim/state", headers=b).json()["simulation_time_ms"]
    for _ in range(10):
        clock.advance(500)
        manager.step_all()
    assert client.get("/api/room/sim/state", headers=b).json()["simulation_time_ms"] >= before + 4000
    assert client.get("/api/room", headers=a).json()["status"] == "FAILED"
    assert state(client, b)["controller_mode"] == "NORMAL"


def test_shared_demo_reset_does_not_touch_rooms_and_rooms_are_optional(setup, wfi, clock, tmp_path):
    client, manager, _ = setup
    a = enter(client)
    run_a = ignite(client, a, clock, "MANUAL-F1-PASSAGE-N")
    shared = client.get("/api/session").json()["run_id"]
    assert client.post("/api/control/reset", json=dict(schema_version=1, run_id=shared, reason="공동 시연 초기화")).status_code == 200
    assert state(client, a)["run_id"] == run_a and causes(client, a) == {"MANUAL-F1-PASSAGE-N"}
    # 방 기능을 켜지 않은 서버에서는 방을 만들 수 없고, 공동 시연은 그대로 동작한다.
    with TestClient(create_app(building=wfi, clock=clock, runs_dir=tmp_path / "plain")) as plain:
        assert plain.post("/api/rooms").status_code == 503
        assert plain.get("/api/state").status_code == 200


def test_run_evidence_stays_on_disk_after_the_room_ends(setup, tmp_path):
    client, manager, clock = setup
    a = enter(client)
    info = client.get("/api/room", headers=a).json()
    ignite(client, a, clock, "MANUAL-F1-PASSAGE-N")
    assert client.delete("/api/room", headers=a).status_code == 204
    run_dir = tmp_path / "runs" / "rooms" / info["room_id"] / info["run_id"]
    assert (run_dir / "events.jsonl").read_text(encoding="utf-8").count("MANUAL-F1-PASSAGE-N") >= 1
    assert '"closed": true' in (run_dir / "manifest.json").read_text(encoding="utf-8")
