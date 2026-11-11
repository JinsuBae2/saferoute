import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Building, BuildingDisplay, Position, StateSnapshot } from "@contracts";
import { ApiError, restartSimulation } from "../api/client";
import { enableSound } from "./alarmSound";
import { ManualFireControl, manualFireSources } from "./manualFire";
import type { ManualAction, ManualResult } from "./manualFire";

type Props = {
  building: Building; display: BuildingDisplay | null; state: StateSnapshot; connected: boolean;
  /** 3D 패널이 넘겨주는 출발점 고르기와 골랐는지 여부. 화재 위치와 함께 정한 뒤 시작한다. */
  startPicker: ReactNode; hasStart: boolean;
  /**
   * 화재 위치. 도면을 눌러서도, 목록에서도 고를 수 있어 두 곳이 같은 값을 봐야 한다.
   * 그래서 관제가 들고 있고 여기서는 보여 주기만 한다(이슈 #21).
   */
  zoneId: string; onZoneId: (zoneId: string) => void;
  ignitionPosition?: Position | null;
  /** 지금 3D를 누르면 무엇이 정해지는지. 화재 위치를 고르면 내 위치 차례로 넘어간다. */
  pickTarget: "NODE" | "ZONE"; onPickTarget: (target: "NODE" | "ZONE") => void;
};

/** Keyed by run in the dashboard: reset drops selection and previous receipts. */
export function ManualFirePanel({ building, display, state, connected, startPicker, hasStart, zoneId, onZoneId, ignitionPosition, pickTarget, onPickTarget }: Props) {
  const control = useMemo(() => new ManualFireControl(building, state.run_id), [building, state.run_id]);
  const mounted = useRef(false);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; result: ManualResult | null; failed: boolean } | null>(null);
  const sources = useMemo(() => manualFireSources(building), [building]);
  const source = sources.find((item) => item.zone_id === zoneId);
  const active = new Set(state.active_causes.filter((cause) => cause.hazard_type === "FIRE").map((cause) => cause.source_id));
  const activeSources = sources.filter((item) => active.has(item.source_id));
  const name = (id: string) => display?.zone_labels[id] ?? building.zones.find((zone) => zone.zone_id === id)?.label ?? id;
  const disabled = pending || !connected;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; control.cancel(); };
  }, [control]);

  async function act(action: ManualAction) {
    if (disabled || busy.current) return;
    // 시연 시작은 사용자가 직접 누른 동작이라 여기서 소리를 켤 수 있다. 이후 경보 변화에는 방송이 스스로 반응한다.
    if (action.kind === "ignite") enableSound();
    busy.current = true;
    setPending(true); setNotice(null);
    const target = action.kind === "clear_all" ? "모든 시험 화재" : name(action.zoneId);
    try {
      const result = await control.run(action);
      if (mounted.current) setNotice({ text: `${target} · ${action.kind === "ignite" ? "발생" : "해제"} ${result.completed}건 서버 수락`, result, failed: false });
    } catch (error) {
      if (mounted.current) setNotice({ text: `${target} · ${error instanceof Error ? error.message : "결과를 확인하지 못했습니다"}`, result: null, failed: true });
    } finally {
      busy.current = false;
      if (mounted.current) setPending(false);
    }
  }

  /** 실행기에 재실행을 요청한다. 성공하면 run_id가 바뀌어 이 패널이 새로 열린다. */
  async function restart() {
    if (pending || busy.current) return;
    busy.current = true;
    setPending(true); setNotice(null);
    try {
      try {
        await restartSimulation(AbortSignal.timeout(8000));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        throw new Error([404, 405].includes(error.status) ? "지금 실행기는 재실행을 지원하지 않습니다" : `${error.message} (${error.code ?? error.status})`, { cause: error });
      }
      if (mounted.current) setNotice({ text: "초기화 · 새 실행으로 다시 시작합니다", result: null, failed: false });
    } catch (error) {
      if (mounted.current) setNotice({ text: `초기화 실패 · ${error instanceof Error ? error.message : "응답을 확인하지 못했습니다"}`, result: null, failed: true });
    } finally {
      busy.current = false;
      if (mounted.current) setPending(false);
    }
  }

  return (
    <div className="manual-fire">
      <h3>시연 · 화재 위치와 내 위치를 정하고 시작합니다</h3>
      <p className="manual-fire__aim" role="status">
        지금 3D 도면을 누르면 <strong>{pickTarget === "ZONE" ? "화재 위치" : "내 위치"}</strong>가 정해집니다.
      </p>
      <ol className="manual-fire__steps">
        <li>
          <label className="manual-fire__zone">화재 위치
            <select value={zoneId} disabled={disabled} onChange={(event) => onZoneId(event.target.value)}>
              <option value="">도면을 누르거나 여기서 고르세요</option>
              {building.zones.map((zone) => <option key={zone.zone_id} value={zone.zone_id} disabled={!sources.some((item) => item.zone_id === zone.zone_id)}>
                {name(zone.zone_id)}{sources.some((item) => item.zone_id === zone.zone_id) ? "" : " · 시험 입력 미등록"}
              </option>)}
            </select>
          </label>
          <button type="button" className="manual-fire__aim-btn" aria-pressed={pickTarget === "ZONE"} disabled={disabled}
            onClick={() => onPickTarget("ZONE")}>도면에서 고르기</button>
          <p className="panel__note">{source ? <>{name(source.zone_id)} · 시험 전용 입력 <code>{source.source_id}</code> · {active.has(source.source_id) ? "화재 활성" : "활성 화재 없음"}</> : "3D에서 방이나 복도를 누르면 그 자리가 화재 위치가 됩니다. AI 감지와 별도의 시험 입력입니다."}</p>
        </li>
        <li>
          {startPicker}
          <button type="button" className="manual-fire__aim-btn" aria-pressed={pickTarget === "NODE"} disabled={disabled}
            onClick={() => onPickTarget("NODE")}>도면에서 고르기</button>
        </li>
        <li>
          <div className="manual-fire__actions">
            <button type="button" className="manual-fire__start" disabled={disabled || !source || !hasStart || active.has(source.source_id)} onClick={() => void act({ kind: "ignite", zoneId, position: ignitionPosition })}>시연 시작</button>
            <button type="button" disabled={pending} onClick={() => void restart()}>초기화</button>
            <button type="button" disabled={disabled || !source || !active.has(source.source_id)} onClick={() => void act({ kind: "clear", zoneId })}>선택 화재 해제</button>
            <button type="button" disabled={disabled || activeSources.length === 0} onClick={() => void act({ kind: "clear_all" })}>시험 화재 모두 해제</button>
          </div>
          <p className="panel__note">경보와 대피는 바로 시작합니다. 불과 연기는 고른 지점에서 문·통로를 따라 점차 퍼지고, 위험해진 통로를 피해 안내가 바뀝니다. 시연용 확산이며 실제 화재 예측이 아닙니다.</p>
          {ignitionPosition && <p className="panel__note">도면에서 찍은 지점이 발화점입니다.</p>}
        </li>
      </ol>
      {activeSources.length > 0 && <ul>{activeSources.map((item) => <li key={item.source_id}>{name(item.zone_id)} · 시험 화재</li>)}</ul>}
      {!connected && <p role="alert">현재 제어 상태를 확인할 수 없어 조작을 잠시 막았습니다.</p>}
      {state.controller_mode === "INITIALIZING" && <p className="panel__note">제어기 준비 중입니다. 시험 입력이 수락돼도 필수 관측과 시작 확인 전에는 경로 안내를 시작하지 않습니다.</p>}
      <p role="status" aria-live="polite">{pending ? "서버 응답을 확인하고 있습니다…" : notice?.text ?? "현재 실행 기준입니다. 실행이 초기화되면 선택과 이전 조작 결과도 초기화됩니다."}
        {notice?.result && (state.guidance_version >= notice.result.guidanceVersion ? " · 현재 서버 상태 반영 확인" : " · 최신 상태 반영 대기")}
      </p>
      {notice?.failed && <p className="panel__note">자동 재시도하지 않습니다. 현재 활성 목록을 확인한 뒤 다시 조작하세요.</p>}
    </div>
  );
}
