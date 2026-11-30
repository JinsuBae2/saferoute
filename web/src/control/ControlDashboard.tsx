/**
 * 관제 화면. 서버가 확정한 한 안내 버전의 상태·위험·경로·단말 현황을 표시한다.
 * 경로나 방향을 여기서 계산하지 않고, 미적용·단절·오래된 버전을 숨기지 않는다.
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { SourceNotice } from "../SourceNotice";
import { inRoom, signPath } from "../api/scope";
import { cctvPose } from "../building/cctv";

import type { Position, StateSnapshot } from "@contracts";


import {
  checkExplanation,
  connectionHealth,
  simulationMatchesRun,
  simulationConnectionLost,
  advanceSignLog,
  defaultDisplays,
  signGlyph,
  observedAgeMs,
  sourceStatus,
  summarizeRoutes,
  summarizeSignChanges,
  summarizeSigns,
  summarizeSources,
} from "./controlModel";
import { agoText, AlarmPanel, SOURCE_STATUS_LABEL, SOURCE_STATUS_TONE } from "./AlarmPanel";
import type { ExplanationBlockReason } from "./controlModel";
import { EXPLANATION_ERROR_LABEL } from "./explanation";
import { readableFact, readableText } from "./readable";
import { useControlSnapshot } from "./useControlSnapshot";
import { DemoControls } from "./DemoControls";
import type { SignDisplayReport } from "../building/BuildingScene";
import { YEONGNAM, yeongnamSupported } from "../building/yeongnam";
import { fireSelectable } from "./manualFire";
import { CameraStation } from "./CameraStation";
import { AiDemoSummary } from "./AiDemoSummary";
import { AlarmSoundBar } from "./AlarmSoundBar";
import { useBuildingData } from "../building/useBuildingData";
import type { SignChangeLog } from "./controlModel";
import type { PeopleCount } from "../building/people";

// three.js는 관제에서만 쓴다. 단말 화면 묶음에 들어가지 않도록 따로 불러온다.
const BuildingPanel = lazy(() => import("../building/BuildingPanel"));

type Mode = StateSnapshot["controller_mode"];
type ApplicationStatus = StateSnapshot["signs"][number]["application_status"];

const MODE_LABEL: Record<Mode, string> = {
  INITIALIZING: "준비 중",
  NORMAL: "평상시",
  EMERGENCY: "화재 대응",
  DEGRADED: "관측 장애",
};

const MODE_TONE: Record<Mode, string> = {
  INITIALIZING: "muted",
  NORMAL: "route",
  EMERGENCY: "fire",
  DEGRADED: "warn",
};

const BLOCK_REASON_LABEL: Record<StateSnapshot["blocked_edges"][number]["reason_codes"][number], string> = {
  ACTIVE_ALARM: "경보로 차단",
  REQUIRED_OBSERVATION_UNKNOWN: "필수 관측 확인 불가",
  NOT_TRAVERSABLE: "설정상 통행 불가",
};

const APPLICATION_LABEL: Record<ApplicationStatus, string> = {
  NOT_ISSUED: "안내를 아직 보내지 않음",
  PENDING: "응답 대기",
  APPLIED: "반영 확인",
  REJECTED: "반영 실패",
  EXPIRED: "응답 없음(기한 지남)",
  DUPLICATE_TERMINAL: "같은 유도등 화면이 둘 이상",
};

/** 시뮬레이션이 완전히 멈춘 사유. 일시적인 연결 끊김은 여기 오지 않고 스스로 다시 시도한다. */
const SIMULATION_FAILURE_LABEL: Record<string, string> = {
  CONTROLLER_UNAVAILABLE: "제어기가 오류를 돌려줬습니다",
  INVALID_RESPONSE: "제어기 응답을 해석하지 못했습니다",
  RUN_MISMATCH: "제어기가 다른 실행으로 바뀌었습니다",
  BUILDING_MISMATCH: "제어기의 건물 자료가 다릅니다",
  SOURCE_CONFLICT: "같은 감지기를 쓰는 다른 실행기가 있습니다",
  LOG_WRITE_FAILED: "실행 기록을 저장하지 못했습니다",
  CONTROLLER_NOT_READY: "제어기가 실행 기록 오류로 멈췄습니다",
};

const APPLICATION_TONE: Record<ApplicationStatus, string> = {
  NOT_ISSUED: "muted",
  PENDING: "warn",
  APPLIED: "route",
  REJECTED: "fire",
  EXPIRED: "warn",
  DUPLICATE_TERMINAL: "fire",
};

const EXPLANATION_BLOCK_LABEL: Record<ExplanationBlockReason, string> = {
  NOT_LOADED: "설명을 아직 받지 못했습니다",
  NOT_READY: "설명을 준비 중이거나 제공할 수 없습니다",
  RUN_MISMATCH: "다른 실행의 설명이라 숨겼습니다",
  BUILDING_MISMATCH: "다른 건물 자료의 설명이라 숨겼습니다",
  GUIDANCE_MISMATCH: "안내가 바뀌어 이전 설명을 숨겼습니다",
  EXPIRED: "설명 유효기간이 지나 숨겼습니다",
  MISSING_FIELDS: "설명 내용이나 근거가 비어 있습니다",
};

function Badge({ tone, children }: { tone: string; children: React.ReactNode }) {
  return <span className={`badge badge--${tone}`}>{children}</span>;
}

/** 0–1 밖의 값이나 0으로 나눈 결과가 와도 막대가 깨지지 않게 가둔다. */
function bar(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
  return Math.min(1, Math.max(0, part / whole));
}

/**
 * 막대 그래프의 칸 높이. 시안에서 가져온 모양 그대로다.
 *
 * 지나온 값을 기록해 그리지 않고 모양을 고정한 것은, 전체 23명을 꼭대기로 재면
 * 서너 명이 빠져나간 동안 막대가 전부 바닥에 깔려 움직이지 않는 것처럼 보이기
 * 때문이다. 높이는 눈금이 아니라 모양이고, 진행은 색으로 읽는다.
 */
const EVAC_SHAPE = [2, 6, 13, 23, 18, 9] as const;
const BLOCKED_SHAPE = [4, 7, 11, 9, 5, 3] as const;

/** filled(0~1)만큼 왼쪽 칸부터 채운다. 채운 칸이 지금까지의 진행이다. */
function Gauge({ shape, filled, className }: { shape: readonly number[]; filled: number; className: string }) {
  const top = Math.max(...shape);
  const safe = Number.isFinite(filled) ? Math.min(1, Math.max(0, filled)) : 0;
  const lit = Math.round(safe * shape.length);
  return (
    <span className={className} aria-hidden="true">
      {shape.map((height, index) => (
        <span
          key={index}
          className={index < lit ? "trail__bar trail__bar--now" : "trail__bar"}
          style={{ height: `${Math.round((height / top) * 100)}%` }}
        />
      ))}
    </span>
  );
}

function Tile({ label, value, note, tone, ratio, lead = false, gauge }: { label: string; value: string; note?: string; tone?: string; ratio?: number; lead?: boolean; gauge?: number }) {
  return (
    <div className={lead ? "tile tile--lead" : "tile"}>
      <span className="tile__label">{label}</span>
      <strong className={tone === undefined ? "tile__value" : `tile__value tile__value--${tone}`}>{value}</strong>
      {/* 수치를 한눈에 가늠하라고 덧댄 장식이다. 값은 바로 위 글자가 전하므로 보조기기에서는 숨긴다. */}
      {ratio !== undefined && (
        <span className={tone === undefined ? "tile__bar" : `tile__bar tile__bar--${tone}`} aria-hidden="true">
          <span className="tile__bar-fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
        </span>
      )}
      {gauge !== undefined && <Gauge shape={BLOCKED_SHAPE} filled={gauge} className="tile__trail" />}
      {note !== undefined && <span className="tile__note">{note}</span>}
    </div>
  );
}

/**
 * folding을 주면 평소에는 제목만 보이고 눌러야 펼쳐진다 (이슈 #21).
 * 한 화면에 표가 네 개나 펼쳐져 있으면 지금 중요한 것이 무엇인지 묻히기 때문이다.
 * 숫자 요약은 위쪽 타일에 그대로 남아 있어, 접어도 현황을 놓치지 않는다.
 */
function Panel({
  title,
  note,
  folding = false,
  children,
}: {
  title: string;
  note?: string;
  folding?: boolean;
  children: React.ReactNode;
}) {
  const head = (
    <>
      <h2>{title}</h2>
      {note !== undefined && <span className="panel__note">{note}</span>}
    </>
  );
  if (!folding) {
    return (
      <section className="panel">
        <header className="panel__head">{head}</header>
        {children}
      </section>
    );
  }
  return (
    <details className="panel panel--folding">
      <summary className="panel__head">{head}</summary>
      {children}
    </details>
  );
}

/** 끊겼다가 다시 이어진 직후 10초 동안만 참이다. */
function useRecoveryNotice(lost: boolean | null, runId: string | null): boolean {
  const wasLost = useRef(false);
  const previousRun = useRef(runId);
  const [recovered, setRecovered] = useState(false);
  useEffect(() => {
    if (previousRun.current !== runId) {
      previousRun.current = runId;
      wasLost.current = false;
      setRecovered(false);
    }
    if (lost === null) {
      wasLost.current = false;
      setRecovered(false);
      return;
    }
    if (lost) {
      wasLost.current = true;
      setRecovered(false);
      return;
    }
    if (!wasLost.current) return;
    wasLost.current = false;
    setRecovered(true);
    const timer = setTimeout(() => setRecovered(false), 10_000);
    return () => clearTimeout(timer);
  }, [lost, runId]);
  return previousRun.current === runId && recovered;
}

export function ControlDashboard() {
  const view = useControlSnapshot();
  const [onlyUnavailable, setOnlyUnavailable] = useState(false);
  const [presentation, setPresentation] = useState(false);
  // 고른 카메라는 미리보기와 3D 강조가 함께 쓴다.
  // 3D가 세어 준 대피 인원. 「대피 현황」을 크게 보여 주려고 받아 둔다(이슈 #21).
  const [people, setPeople] = useState<PeopleCount | null>(null);
  /**
   * 시연에서 고른 화재 위치. 도면 클릭과 목록이 같은 값을 써야 해서 여기에 둔다(이슈 #21).
   * 실행이 바뀌면 고른 것도 버린다. 실행 번호를 함께 담아 두면 효과 없이 저절로 비워진다.
   */
  const [fire, setFire] = useState<{ readonly runId: string; readonly zoneId: string; readonly position?: Position } | null>(null);
  /** 화재 위치로 쓸 수 없어 거절한 구역. 이유를 「시연 시작」 옆에 보여 준다. */
  const [refused, setRefused] = useState<{ readonly runId: string; readonly zoneId: string } | null>(null);
  /** 3D를 누르면 무엇이 정해지는지. 시연은 화재 위치부터 고르므로 구역으로 시작한다. */
  const [pickTarget, setPickTarget] = useState<"NODE" | "ZONE">("ZONE");
  // 머리말(시연 시작)은 화면 위에 붙어 있다. 그 높이만큼 3D 칸을 내려 붙이도록 CSS에 알린다.
  const mainRef = useRef<HTMLElement>(null);
  const loaded = view.state !== null;
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (header === null) return;
    const observer = new ResizeObserver(() => mainRef.current?.style.setProperty("--control-header", `${header.offsetHeight}px`));
    observer.observe(header);
    return () => observer.disconnect();
    // 머리말은 첫 상태를 받은 뒤에야 그려진다.
  }, [loaded]);
  /** 3D에서 고른 내 위치. 머리말의 「시연 시작」이 이것까지 있어야 열린다(이슈 #21). */
  const [startNode, setStartNode] = useState<string | null>(null);
  /** 선택형 시연 「영남이」를 준비한 실행. 실행이 바뀌면 저절로 풀린다. */
  const [armedRun, setArmedRun] = useState<string | null>(null);
  /** 3D가 유도등 면을 실제로 다시 그린 결과. 별도 단말의 응답과 따로 본다. */
  const [signDisplay, setSignDisplay] = useState<SignDisplayReport | null>(null);
  const [signLog, setSignLog] = useState<SignChangeLog | null>(null);
  const snapshot = view.state;
  useEffect(() => { if (snapshot !== null) setSignLog((previous) => advanceSignLog(previous, snapshot)); }, [snapshot]);
  const [selectedCamera, setCamera] = useState<{ runId: string; sourceId: string | null; fixed: boolean; locate: number } | null>(null);
  const state = view.state;
  const space = useBuildingData(state);
  const display = space.display;
  const camera = selectedCamera && selectedCamera.runId === state?.run_id ? selectedCamera : null;
  const sourceId = camera?.sourceId ?? null;
  const fixedId = camera?.fixed ? sourceId : null;
  const cctv = useMemo(() => cctvPose(space.building, display, fixedId), [space.building, display, fixedId]);

  const health = connectionHealth(view.lastStateSuccessAtMs, view.nowMs, view.pollIntervalMs * 3);

  const defaults = useMemo(() => (space.building === null ? null : defaultDisplays(space.building.signs)), [space.building]);
  // 실행 중이거나 시작을 기다리는 동안의 연결 끊김. 실행기가 스스로 다시 시도한다.
  // 다른 실행·영구 실패·종료는 복구로 표시하지 않는다.
  const simulationLink = simulationConnectionLost(view.simulation, state);
  const recovered = useRecoveryNotice(simulationLink, state?.run_id ?? null);
  const simulationLost = simulationLink === true;

  if (state === null) {
    return (
      <main className="control">
        <Panel title="제어기에 연결하는 중">
          <p className="panel__empty">
            {view.stateError ?? "상태를 기다리는 중입니다."}
            <br />
            서버가 실행 중인지 확인하세요.
          </p>
        </Panel>
        <footer className="control__footer"><SourceNotice /></footer>
      </main>
    );
  }

  const selectCamera = (id: string | null) => setCamera({
    runId: state.run_id, sourceId: id, fixed: id !== null, locate: camera?.locate ?? 0,
  });
  const signs = summarizeSigns(state);
  const routes = summarizeRoutes(state);
  const sources = summarizeSources(state);
  const explanation = checkExplanation(view.explanation, state);
  const simulation = simulationMatchesRun(view.simulation, state) ? view.simulation : null;
  const signChanges = summarizeSignChanges(state, defaults);
  const stale = health.stale || view.stateError !== null;
  /** 경보는 해제됐지만 시작한 대피가 끝나지 않았다. 정상 복구(평상시)와 구분해 보여 준다. */
  const finishing = state.controller_mode === "NORMAL" && people !== null && people.moving + people.stuck > 0;
  const armed = armedRun === state.run_id && space.building !== null && yeongnamSupported(space.building);
  const fireZone = armed ? YEONGNAM.zoneId : fire !== null && fire.runId === state.run_id ? fire.zoneId : "";
  /**
   * 지금 도면을 누르면 무엇이 정해지는지. 화재 위치가 비어 있으면 거기부터 고른다.
   * 「처음부터」로 실행이 바뀌면 고른 화재 위치가 버려지므로, 내 위치에 갇히지 않고
   * 저절로 화재 위치로 돌아온다(이슈 #189).
   */
  const aim = fireZone === "" ? "ZONE" : pickTarget;
  const visibleRoutes = onlyUnavailable
    ? state.routes.filter((route) => route.reason_codes.length > 0)
    : state.routes;

  return (
    <main ref={mainRef} className={presentation ? "control control--presentation" : "control"}>
      <header ref={headerRef} className="control__header">
        <div>
          <h1>saferoute 관제{!inRoom() && <small className="control__shared"> · 공동 시연 (조작이 모든 사람에게 적용됩니다)</small>}</h1>
          <details className="control__ids">
            <summary>기술 정보</summary>
            실행 <code>{state.run_id}</code> · {state.building_id} v{state.building_version} · 안내 버전{" "}
            <strong>{state.guidance_version}</strong> · 기준 시각 {state.generated_at}
          </details>
        </div>
        {space.building !== null && (
          <DemoControls
            key={`${state.run_id}/${state.building_id}/${state.building_version}`}
            building={space.building}
            display={display}
            state={state}
            connected={!health.stale && view.stateError === null}
            zoneId={fireZone}
            ignitionPosition={armed ? YEONGNAM.ignition : fire?.runId === state.run_id ? fire.position : null}
            hasStart={armed || startNode !== null}
            scenario={yeongnamSupported(space.building) ? { armed, onToggle: () => setArmedRun(armed ? null : state.run_id) } : undefined}
            refusedZoneId={refused?.runId === state.run_id ? refused.zoneId : null}
          />
        )}
        <div className="control__actions">
          {!inRoom() && <Link className="chip" to="/room">개인 체험 시작</Link>}
          <button type="button" className={presentation ? "chip chip--on" : "chip"}
            aria-pressed={presentation} onClick={() => setPresentation((previous) => !previous)}>
            {presentation ? "기본 관제로 돌아가기" : "AI 시연 보기"}
          </button>
          <Badge tone={finishing ? "warn" : MODE_TONE[state.controller_mode]}>{finishing ? "경보 해제 · 대피 마무리 중" : MODE_LABEL[state.controller_mode]}</Badge>
        </div>
      </header>

      {(health.stale || view.stateError !== null) && (
        <p className="control__alert">
          {view.stateError ?? "제어 상태 조회가 지연되고 있습니다."}{" "}
          {health.ageMs === null
            ? "아직 한 번도 읽지 못했습니다."
            : `마지막 조회 ${(health.ageMs / 1000).toFixed(1)}초 전. 아래 값은 그때 기준입니다.`}
        </p>
      )}

      <AlarmSoundBar state={state} stale={stale} building={space.building} display={display} finishing={finishing} />

      {simulationLost && (
        <p className="control__alert" role="alert">
          시뮬레이션이 제어기에 감지 정보를 전달하지 못하고 있습니다. 1초마다 다시 시도하며, 연결되면 초기화 없이 이어집니다.
          {" "}전달이 끊긴 동안 감지 정보가 만료되면 제어기는 해당 구간의 경로 안내를 멈춥니다.
        </p>
      )}
      {!simulationLost && recovered && (
        <p className="control__alert control__alert--ok" role="status">
          시뮬레이션과 제어기의 연결이 복구됐습니다. 끊긴 동안 밀린 옛 감지 정보는 쓰지 않고 새 정보부터 반영합니다.
        </p>
      )}
      {simulation?.status === "FAILED" && (
        <p className="control__alert" role="alert">
          시뮬레이션이 멈췄습니다. {SIMULATION_FAILURE_LABEL[simulation.error_code ?? ""] ?? "원인을 확인하지 못했습니다"}
          {simulation.error_code !== null && <> (<code>{simulation.error_code}</code>)</>}. 새 감지 정보가 오지 않아 경로 안내가 멈춥니다. 위의 「처음부터」로 다시 시작하세요.
        </p>
      )}

      <div className="tiles control__overview">
        <Tile
          label="활성 경보"
          lead
          value={`${state.active_causes.length}건`}
          note={state.active_causes.length === 0 ? "원인별 해제만 가능" : "확인 해제 전까지 유지"}
        />
        <Tile
          label="차단"
          value={`지점 ${state.blocked_nodes.length} · 통로 ${state.blocked_edges.length}`}
          tone={state.blocked_nodes.length > 0 ? "warn" : undefined}
          gauge={bar(state.blocked_nodes.length, routes.total)}
        />
        {/* 시연에서 제일 많이 보는 수치라 나머지 넷이 비운 자리를 다 쓴다(이슈 #21). */}
        <section className="panel evac tile--wide">
          <header className="panel__head">
            <h2>대피 현황</h2>
            <span className="panel__note">시연용 인원입니다. 실제 재실 인원이 아닙니다</span>
          </header>
          {people === null ? (
            <p className="panel__empty">3D에서 「대피 인원」을 켜면 표시됩니다.</p>
          ) : (
            <>
              <div className="evac__counts">
                <div><span>이동</span><strong>{people.moving}</strong></div>
                <div><span>탈출</span><strong className="evac__out">{people.out}</strong></div>
                <div><span>대기</span><strong>{people.waiting}</strong></div>
                <div><span>멈춤</span><strong className={people.stuck > 0 ? "evac__stuck" : undefined}>{people.stuck}</strong></div>
                {/* 전체 인원 중 얼마나 빠져나갔는지. 왼쪽 칸부터 채워진다. */}
                <Gauge shape={EVAC_SHAPE} filled={bar(people.out, people.total)} className="evac__trail" />
              </div>
              <p className="panel__note">
                전체 {people.total}명
                {people.done && " · 전원 탈출"}
                {people.stuck > 0 && " · 멈춘 사람은 서버가 안내할 출구를 찾지 못한 자리입니다"}
                {people.lostSeconds > 0 && ` · 화면이 멈춰 있던 ${people.lostSeconds}초는 이동에 반영되지 않았습니다`}
              </p>
            </>
          )}
        </section>
      </div>

      {signs.mixedVersion && (
        <p className="control__alert control__alert--warn">
          유도등들이 서로 다른 안내 버전을 표시하고 있습니다. 이전 버전 {signs.behindGuidance}대.
        </p>
      )}

      {space.displayError !== null && <p className="panel__note">위치 이름 표시: {space.displayError} · 기본 ID로 표시합니다.</p>}

      {presentation && <AiDemoSummary state={state} building={space.building} display={display}
        sourceId={sourceId} stale={stale} />}

      <div className="control__visuals">
        <div className="control__building">
          <Suspense
            fallback={
              <section className="panel">
                <p className="panel__empty">건물 3D를 불러오는 중입니다.</p>
              </section>
            }
          >
            <BuildingPanel
              state={state}
              simulation={simulation}
              building={space.building}
              display={display}
              buildingError={space.buildingError}
              highlightSourceId={sourceId}
              cctv={cctv}
              onCamera={selectCamera}
              locateRequest={camera?.locate ?? 0}
              stale={stale}
              onPeopleCount={setPeople}
              onStartNode={setStartNode}
              yeongnamArmed={armed}
              onSignDisplay={setSignDisplay}
              pickTarget={aim}
              onPickTarget={setPickTarget}
              onPickZone={(zoneId, position) => {
                if (space.building !== null && !fireSelectable(space.building, zoneId)) {
                  setRefused({ runId: state.run_id, zoneId });
                  return;
                }
                setRefused(null);
                // 도면에서 화재 위치를 직접 고르면 일반 체험이다.
                setArmedRun(null);
                setFire({ runId: state.run_id, zoneId, position });
                // 화재 위치를 정했으면 다음은 내 위치다. 한 번 더 누르면 바로 이어진다.
                setPickTarget("NODE");
              }}
            />
          </Suspense>
        </div>

        <div className="control__side">
          <CameraStation
            key={state.run_id}
            state={state}
            building={space.building}
            display={display}
            selectedSourceId={sourceId}
            onSelect={selectCamera}
            onLocate={(id) => setCamera(previous => ({
              runId: state.run_id, sourceId: id, fixed: false, locate: (previous?.locate ?? 0) + 1,
            }))}
          />

      <Panel
        title="상황 설명"
        note="AI(Amazon Bedrock)가 쓴 설명 · 제어 판단과 별개이며 새 행동 지시를 만들지 않습니다"
      >
        {explanation.usable ? (
          <div className="explanation">
            {/* 모델은 내부 ID로 쓴다. 보여 줄 때만 화면 이름으로 바꾼다. */}
            <p className="explanation__text">{readableText(explanation.explanation.summary ?? "", space.building, display)}</p>
            <details className="explanation__meta">
              <summary>AI 작성 · 근거 {explanation.explanation.fact_refs.length}건 보기</summary>
              <ul className="explanation__facts">
                {explanation.explanation.fact_refs.map((ref) => (
                  <li key={ref} title={ref}>{readableFact(ref, space.building, display)}</li>
                ))}
              </ul>
              근거 시각 {explanation.explanation.basis_generated_at} · 안내 버전{" "}
              {explanation.explanation.guidance_version} · 모델 {explanation.explanation.model_id ?? "미기재"}
            </details>
          </div>
        ) : (
          <p className="panel__empty">
            {/* 연결 실패·실행 대기·생성 실패를 나눠 말한다. HTTP 상태값만 보여 주지 않는다. */}
            {view.explanationError !== null ? (
              <span title={view.explanationError}>상황 설명 미연결 · 설명 서버가 연결되지 않았습니다. 경로·방향 안내에는 영향이 없습니다.</span>
            ) : view.explanation?.status === "PENDING" ? (
              "실행 대기 · 현재 안내에 대한 설명을 만들고 있습니다."
            ) : view.explanation?.error_code != null ? (
              <span title={view.explanation.error_code}>생성 실패 · {EXPLANATION_ERROR_LABEL[view.explanation.error_code]}.</span>
            ) : (
              EXPLANATION_BLOCK_LABEL[explanation.reason]
            )}
            <br />
            설명이 없어도 경로·방향·유도등 반영 현황은 아래 제어 결과로 계속 표시됩니다.
          </p>
        )}
      </Panel>

      <Panel title="감지 정보" note="정보를 받고 있는지만 보여 줍니다. 최신 정보를 받아도 그 내용이 경보일 수 있습니다" folding>
          <table className="grid">
            <thead>
              <tr>
                <th>감지기·카메라</th>
                <th>수신 상태</th>
                <th>마지막 관측</th>
                <th>순번</th>
              </tr>
            </thead>
            <tbody>
              {state.sources.map((source) => (
                <tr key={source.source_id}>
                  <td>
                    <span title={source.source_id}>{display?.sources[source.source_id]?.label ?? source.source_id}</span>
                    {display !== null && <small className="location-detail">
                      관측: {display.zone_labels[space.building?.sources.find((item) => item.source_id === source.source_id)?.zone_id ?? ""] ?? "미확인"}
                      {display.sources[source.source_id]?.installation?.basis === "SIMULATED" ? " · 가상 설치 위치" : display.sources[source.source_id]?.installation === null ? " · 설치 위치 미확인" : " · 실측 설치 위치"}
                    </small>}
                  </td>
                  <td>
                    <span title={source.validity}><Badge tone={SOURCE_STATUS_TONE[sourceStatus(source.validity)]}>{SOURCE_STATUS_LABEL[sourceStatus(source.validity)]}</Badge></span>
                  </td>
                  <td className="grid__dim" title={source.last_observed_at ?? undefined}>{agoText(observedAgeMs(state, source))}</td>
                  <td className="grid__dim">{source.last_source_sequence ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

      <Panel title="활성 경보" note="화재·연기 모두 원인별로 확인한 뒤 해제합니다" folding>
          <AlarmPanel key={`${state.run_id}/${state.building_id}/${state.building_version}`} state={state} building={space.building} display={display} connected={!stale} />
        </Panel>

      <Panel
        title="차단 구간"
        note="경보·필수 관측 미확인·설정상 통행 제한을 표시합니다"
        folding
      >
        {state.blocked_nodes.length === 0 && state.blocked_edges.length === 0 ? (
          <p className="panel__empty">차단된 지점·통로가 없습니다.</p>
        ) : (
          <div className="blocked">
            <div>
              <h3>지점 {state.blocked_nodes.length}</h3>
              <ul>
                {state.blocked_nodes.map((node) => (
                  <li key={node.node_id}>
                    <span title={node.node_id}>{display?.node_labels[node.node_id] ?? node.node_id}</span> · <span className="grid__dim" title={node.reason_codes.join(", ")}>{node.reason_codes.map((code) => BLOCK_REASON_LABEL[code]).join(" · ")}</span>
                    {node.source_ids.length > 0 && <small className="location-detail">원인: {node.source_ids.map((id) => display?.sources[id]?.label ?? id).join(", ")}</small>}
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <h3>통로 {state.blocked_edges.length}</h3>
              <ul>
                {state.blocked_edges.map((edge) => {
                  const path = space.building?.edges.find((item) => item.edge_id === edge.edge_id);
                  const label = path === undefined ? edge.edge_id
                    : `${display?.node_labels[path.from_node_id] ?? path.from_node_id} → ${display?.node_labels[path.to_node_id] ?? path.to_node_id}`;
                  return (
                    <li key={edge.edge_id}>
                      <span title={edge.edge_id}>{label}</span>{" · "}
                      <span className="grid__dim" title={edge.reason_codes.join(", ")}>{edge.reason_codes.map((code) => BLOCK_REASON_LABEL[code]).join(" · ")}</span>
                      {edge.source_ids.length > 0 && <small className="location-detail">원인: {edge.source_ids.map((id) => display?.sources[id]?.label ?? id).join(", ")}</small>}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
      </Panel>

      <Panel
        title="별도 유도등 단말 응답 (상세)"
        note="유도등 화면(별도 단말)이 안내를 표시하고 스스로 응답한 것만 셉니다. 3D 화면의 표시나 서버의 방향 계산과는 다른 확인입니다"
        folding
      >
        <p className="panel__note">
          단말 연결 {state.signs.filter((sign) => sign.terminals.length > 0).length}대 · 응답(반영 확인) {signs.byStatus.APPLIED}대 · 응답 대기 {signs.byStatus.PENDING}대
          {" · "}기한 지남 {signs.byStatus.EXPIRED}대 · 반영 실패 {signs.byStatus.REJECTED}대 · 중복 단말 {signs.byStatus.DUPLICATE_TERMINAL}대 · 안내 미발행 {signs.byStatus.NOT_ISSUED}대
          {signs.mixedVersion && ` · 이전 안내 버전 ${signs.behindGuidance}대`}
          {" · "}연결된 단말이 없어도 3D의 유도등 방향 안내는 계속됩니다
        </p>
        <table className="grid">
          <thead>
            <tr>
              <th>유도등</th>
              <th>현재 안내</th>
              <th>반영 상태</th>
              <th>명령</th>
              <th>유도등 화면</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {state.signs.map((sign) => {
              const command = sign.latest_command;
              const behind = command !== null && command.guidance_version !== state.guidance_version;
              return (
                <tr key={sign.sign_id}>
                  <td>
                    <span title={sign.sign_id}>{display?.signs[sign.sign_id]?.label ?? sign.sign_id}</span>
                    {display !== null && <small className="location-detail">{display.signs[sign.sign_id]?.kind === "EXIT_LOCATION" ? "출구 위치 표지" : "가변 방향 안내"}</small>}
                  </td>
                  <td>
                    {sign.faces.map((face) => (
                      <span key={face.face_id} className="face-chip">
                        {face.face_id} {face.display ?? face.mode}
                      </span>
                    ))}
                  </td>
                  <td>
                    <span title={sign.application_status}><Badge tone={APPLICATION_TONE[sign.application_status]}>
                      {APPLICATION_LABEL[sign.application_status]}
                    </Badge></span>
                  </td>
                  <td className="grid__dim">
                    {command === null ? (
                      "—"
                    ) : (
                      <>
                        #{command.command_sequence} · v{command.guidance_version}
                        {behind && <span className="grid__behind"> 이전 버전</span>}
                      </>
                    )}
                  </td>
                  <td className="grid__dim">
                    {sign.terminals.length === 0
                      ? "없음"
                      : sign.terminals
                          .map((terminal) => `${terminal.terminal_instance_id.slice(0, 8)}${terminal.verified ? "" : "(미검증)"}`)
                          .join(", ")}
                  </td>
                  <td>
                    <Link className="grid__link" to={signPath(sign.sign_id)}>
                      유도등 화면 열기
                    </Link>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>

      <Panel
        title="경로"
        note="경로 점수는 경로를 고르는 데 쓰는 값입니다. 거리나 피난 시간이 아닙니다"
        folding
      >
        <label className="filter">
          <input
            type="checkbox"
            checked={onlyUnavailable}
            onChange={(event) => setOnlyUnavailable(event.target.checked)}
          />
          안내 불가만 보기 ({routes.unavailable}곳)
        </label>

        {routes.reasons.length > 0 && (
          <p className="panel__note">
            사유: {routes.reasons.map(([reason, count]) => `${reason} ${count}`).join(" · ")}
          </p>
        )}

        <div className="grid__scroll">
          <table className="grid">
            <thead>
              <tr>
                <th>지점</th>
                <th>다음</th>
                <th>목적지</th>
                <th>경로 점수</th>
                <th>사유</th>
              </tr>
            </thead>
            <tbody>
              {visibleRoutes.map((route) => (
                <tr key={route.node_id}>
                  <td>
                    <span title={route.node_id}>{display?.node_labels[route.node_id] ?? route.node_id}</span>
                  </td>
                  <td>{route.next_node_id === null ? "—" : display?.node_labels[route.next_node_id] ?? route.next_node_id}</td>
                  <td>{route.exit_id === null ? "—" : display?.exit_labels[route.exit_id] ?? route.exit_id}</td>
                  <td className="grid__dim">{route.cost ?? "—"}</td>
                  <td className="grid__reason">{route.reason_codes.join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel
        title="연기"
        note="시뮬레이션의 구역별 연기 농도입니다. 제어기는 이 값이 아니라 감지기 관측으로 판단합니다"
        folding
      >
        {simulation === null ? (
          <p className="panel__empty">
            시나리오 실행기가 연결되지 않았습니다.
            {view.simulationError !== null && ` (${view.simulationError})`}
            <br />
            제어 결과 표시에는 영향이 없습니다.
          </p>
        ) : (
          <>
            <p className="panel__note">
              <code>{simulation.scenario_id}</code> · {simulation.status} · 진행 {simulation.simulation_time_ms}ms
            </p>
            <ul className="smoke">
              {simulation.zones.map((zone) => (
                <li key={zone.zone_id}>
                  <span title={zone.zone_id}>{display?.zone_labels[zone.zone_id] ?? zone.zone_id}</span>
                  <span className="smoke__bar" aria-hidden>
                    <span style={{ width: `${Math.round(zone.smoke * 100)}%` }} />
                  </span>
                  <span className="grid__dim">{zone.smoke.toFixed(2)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>

        </div>
      </div>

      {/* 첫 화면에서는 3D와 CCTV를 먼저 본다. 확인용 수치는 내려서 본다(이슈 #21). */}
      <div className="tiles control__metrics">
        <Tile
          label="경로 안내 가능 위치"
          value={`${routes.guided} / ${routes.total}곳`}
          ratio={bar(routes.guided, routes.total)}
          tone={routes.unavailable > 0 ? "warn" : "route"}
          note={(() => {
            // 그 자리가 차단된 곳과, 자리는 멀쩡하지만 출구에 닿지 못하는 곳은 성격이 다르다. 사람이 있는지는 알 수 없다.
            const count = Object.fromEntries(routes.reasons);
            const inside = count.ORIGIN_BLOCKED ?? 0;
            const cutOff = count.NO_REACHABLE_EXIT ?? 0;
            return inside + cutOff > 0
              ? `안내 불가 ${routes.unavailable}곳 (차단 구역 안 ${inside} · 고립 가능 ${cutOff})`
              : `안내 불가 ${routes.unavailable}곳`;
          })()}
        />
        <Tile
          label="감지 정보"
          value={`${sources.total}개 중 ${sources.valid}개`}
          ratio={bar(sources.valid, sources.total)}
          tone={sources.anyUnconfirmed ? "warn" : "route"}
          note={`최신 정보 수신 ${sources.valid}개 · 아직 입력 없음 ${sources.initializing}개(시험 입력·카메라는 쓸 때만 보냅니다) · 만료 ${sources.stale}개 · 감지 불가 ${sources.unavailable}개 · 최신 정보가 위험 없음을 뜻하지는 않습니다`}
        />
        {(() => {
          // 3D 화면이 실제로 면을 다시 그린 결과다. 서버 상태를 받은 것만으로 표시했다고 치지 않고, 별도 단말의 응답으로 꾸미지도 않는다.
          const current = signDisplay !== null && signDisplay.runId === state.run_id;
          const upToDate = current && signDisplay.guidanceVersion === state.guidance_version;
          const visible = current ? signDisplay.drawn + signDisplay.failed : 0;
          return (
            <Tile
              label="3D 유도등 표시 상태"
              value={!current ? "확인 불가" : visible === 0 ? "표시 대상 없음" : `보이는 ${visible}대 중 ${signDisplay.drawn}대`}
              ratio={current && visible > 0 ? bar(signDisplay.drawn, visible) : undefined}
              tone={!current || visible === 0 ? undefined : stale || !upToDate || signDisplay.failed > 0 ? "warn" : "route"}
              note={!current ? "3D 화면이 유도등을 그리지 않았습니다(불러오는 중이거나 3D를 표시할 수 없음)"
                : `${stale ? "연결 지연 · 마지막으로 그린 안내" : upToDate ? "현재 안내" : "갱신 대기 · 그린 안내"} v${signDisplay.guidanceVersion}`
                  + (signDisplay.failed > 0 ? ` · 면을 그리지 못함 ${signDisplay.failed}대` : "")
                  + (signDisplay.hidden > 0 ? ` · 숨긴 층의 ${signDisplay.hidden}대는 집계에서 제외(고장 아님)` : "")
                  + ` · 전체 ${signDisplay.total}대 · 이 화면의 표시 기준이며 실제 장치 응답이 아닙니다`}
            />
          );
        })()}
        <Tile
          label="현재 우회 안내 유도등"
          value={signChanges === null ? "확인 불가" : `${signChanges.changed}대`}
          tone={signChanges !== null && signChanges.changed > 0 ? "warn" : undefined}
          note={signChanges === null ? "건물 자료를 읽지 못했습니다"
            : `지금 평상시와 다른 방향을 안내하는 대수(서버 계산 기준, 누적 변경 횟수 아님) · 안내 중단(꺼짐) ${signChanges.stopped}대 · 별도 단말 응답 ${signs.byStatus.APPLIED}대는 아래 상세 참고`}
        />
        <div className="tile">
          <span className="tile__label">최근 방향 변경</span>
          {signLog === null || signLog.runId !== state.run_id || signLog.changes.length === 0 ? (
            <strong className="tile__value">없음</strong>
          ) : (
            <ul className="tile__list">
              {signLog.changes.map((change) => (
                <li key={`${change.signId}/${change.faceId}/${change.guidanceVersion}`}>
                  <span title={`${change.signId} ${change.faceId}`}>{display?.signs[change.signId]?.label ?? change.signId}</span>{" "}
                  <strong>{signGlyph(change.before)} ⇒ {signGlyph(change.after)}</strong>{" "}
                  <small>{new Date(change.at).toLocaleTimeString("ko-KR", { hour12: false })} · v{change.guidanceVersion}</small>
                </li>
              ))}
            </ul>
          )}
          <span className="tile__note">
            이번 실행에서 화살표가 실제로 바뀐 면(서버 계산 기준). 같은 상태를 다시 받은 것은 세지 않습니다
            {signLog !== null && signLog.runId === state.run_id && signLog.lastArrow + signLog.lastRouteOnly > 0
              && ` · 마지막 갱신: 화살표 변경 ${signLog.lastArrow}면, 경로만 바뀌고 화살표는 같은 면 ${signLog.lastRouteOnly}면`}
          </span>
        </div>
      </div>

      <footer className="control__footer">
        시험 조작 패널 외에는 조회만 합니다. 화면을 닫아도 활성 경보와 제어기·유도등 화면은 그대로 유지됩니다.
        <SourceNotice />
      </footer>
    </main>
  );
}
