import type { Building, BuildingDisplay, StateSnapshot } from "@contracts";
import { describeJourney, ROUTE_REASON_LABEL } from "./journey";
import type { Person } from "./people";

export type FollowPose = {
  x: number; z: number; yaw: number;
  nodeId: string; toNodeId: string | null; routeNodeId: string;
  personIndex: number; runId: string; moving: boolean; evacuating: boolean;
};

/** 선택 위치와 같은 층에서 아직 탈출하지 않은 사람을 고른다. */
export function nearestPerson(building: Building, people: readonly Person[], startId: string): number | null {
  const nodes = new Map(building.nodes.map(node => [node.node_id, node]));
  const start = nodes.get(startId);
  if (!start) return null;
  let nearest: number | null = null;
  let distance = Infinity;
  people.forEach((person, index) => {
    const from = nodes.get(person.from);
    const to = person.to === null ? undefined : nodes.get(person.to);
    if (!from || person.status === "OUT" || (person.returning ? to : from)?.floor_id !== start.floor_id) return;
    const x = from.position.x + ((to?.position.x ?? from.position.x) - from.position.x) * person.progress;
    const z = from.position.z + ((to?.position.z ?? from.position.z) - from.position.z) * person.progress;
    const value = Math.hypot(x - start.position.x, z - start.position.z);
    if (value < distance) { distance = value; nearest = index; }
  });
  return nearest;
}

export function nearbyQr(building: Building, pose: FollowPose) {
  // shortcut: 위치 QR 자산은 WFI v5용이다. 다른 건물에는 해당 위치 자산을 먼저 생성한다.
  if (building.building_id !== "WFI" || building.building_version !== 5) return null;
  const origin = building.nodes.find(node => node.node_id === pose.routeNodeId);
  return building.signs.map(sign => ({ sign, node: building.nodes.find(node => node.node_id === sign.node_id) }))
    .filter(({ node }) => node && node.floor_id === origin?.floor_id
      && (node.node_id === pose.nodeId || node.node_id === pose.toNodeId)
      && Math.hypot(node.position.x - pose.x, node.position.z - pose.z) <= 4)
    .sort((a, b) => Math.hypot(a.node!.position.x - pose.x, a.node!.position.z - pose.z)
      - Math.hypot(b.node!.position.x - pose.x, b.node!.position.z - pose.z))[0]?.sign ?? null;
}

type Guidance =
  | { kind: "UNAVAILABLE" | "BLOCKED"; instruction: string; detail: string }
  | { kind: "ROUTE"; instruction: string; detail: string; path: readonly string[]; exitLabel: string; arrow: number; stairs: boolean; floorId: string; floorLabel: string; floorTransition: string | null; mapHint: string };

export function phoneGuidance(building: Building, display: BuildingDisplay | null, state: StateSnapshot, pose: FollowPose, stale: boolean): Guidance {
  if (stale || state.run_id !== pose.runId) return { kind: "UNAVAILABLE", instruction: "안내 연결 확인 중", detail: "최신 경로를 받을 때까지 기다려 주세요" };
  const journey = describeJourney(building, display, state, pose.routeNodeId);
  if (journey.kind !== "ROUTE") return { kind: "BLOCKED", instruction: "이동 가능한 경로 없음", detail: journey.kind === "NO_ROUTE" ? journey.reasons.map(reason => ROUTE_REASON_LABEL[reason]).join(" · ") : "현재 위치의 안내를 확인할 수 없습니다" };
  const node = building.nodes.find(n => n.node_id === pose.routeNodeId)!;
  const returning = pose.routeNodeId !== pose.nodeId;
  const targetId = returning ? pose.routeNodeId : journey.path[1] ?? journey.path[0];
  const target = building.nodes.find(n => n.node_id === targetId)!;
  const floorLabel = (id: string) => display?.floor_labels[id] ?? building.floors.find(f => f.floor_id === id)?.label ?? id;
  const stairs = target.floor_id !== node.floor_id;
  const changingFloor = stairs && pose.moving && pose.toNodeId === targetId;
  const floorTransition = changingFloor ? `${floorLabel(node.floor_id)} → ${floorLabel(target.floor_id)}` : null;
  const mapHint = changingFloor ? `${floorLabel(target.floor_id)} 도착하면 지도 전환` : "파란 점은 내 위치";
  const angle = Math.atan2(Math.sin(Math.atan2(target.position.x - pose.x, target.position.z - pose.z) - pose.yaw), Math.cos(Math.atan2(target.position.x - pose.x, target.position.z - pose.z) - pose.yaw));
  const direction = Math.abs(angle) < 0.55 ? "앞으로 이동" : Math.abs(angle) > 2.5 ? "뒤로 돌아 이동" : angle > 0 ? "왼쪽으로 이동" : "오른쪽으로 이동";
  const instruction = returning ? "안내가 바뀌어 돌아가는 중" : stairs ? `${floorLabel(target.floor_id)}으로 ${target.position.y < node.position.y ? "내려가세요" : "올라가세요"}` : journey.atExit ? "출구에 도착했습니다" : direction;
  const upcoming = journey.steps.find(step => step.kind === "STAIRS");
  const detail = stairs ? "계단을 따라 이동하세요" : upcoming?.kind === "STAIRS" ? `${upcoming.stair} · ${upcoming.toFloor} 방향` : `${journey.exitLabel}까지 안내합니다`;
  return { kind: "ROUTE", instruction, detail, path: journey.path, exitLabel: journey.exitLabel, arrow: -angle * 180 / Math.PI, stairs, floorId: node.floor_id, floorLabel: floorLabel(node.floor_id), floorTransition, mapHint };
}
